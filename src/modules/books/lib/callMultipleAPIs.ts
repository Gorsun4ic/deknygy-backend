import { type ApiCall } from '../interfaces/services.type';
import {
  getSearchFanoutBudgetMs,
  getStoreScraperTimeoutMs,
} from '../constants/api-timeout';
import { Logger } from '@nestjs/common';
import { type IBookInfo } from '../../common/interfaces/api/book.info';
import { type StoreCircuitBreakerService } from '../resilience/circuit-breaker.service';
import {
  extractHttpStatus,
  runWithHttpAbortSignal,
} from '../../common/http/resilient-http.config';
import {
  canonicalFormatToCode,
  classifyOfferFormat,
} from '../utils/offer-format.util';

export interface StoreCallOutcome {
  name: string;
  books: IBookInfo[];
  ok: boolean;
  skippedByCircuit: boolean;
  timedOut?: boolean;
  latencyMs: number;
  statusCode?: number;
  errorMessage?: string;
}

export interface MultiApiCallSummary {
  resultsByStore: IBookInfo[][];
  outcomes: StoreCallOutcome[];
  failedStores: string[];
  timedOutStores: string[];
  slowestStore: string | null;
  slowestStoreMs: number;
  fanoutMs: number;
  healthyStoreCount: number;
  allStoresFailed: boolean;
}

function isTimeoutOrAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { name?: string; code?: string; message?: string };
  if (
    err.name === 'AbortError' ||
    err.name === 'TimeoutError' ||
    err.code === 'ERR_CANCELED' ||
    err.code === 'ECONNABORTED' ||
    err.code === 'ETIMEDOUT'
  ) {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message.toLowerCase() : '';
  return (
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('aborted')
  );
}

export const callMultipleAPIsWithMeta = async (
  query: string,
  apiList: ApiCall[],
  timeout?: number,
  circuitBreaker?: StoreCircuitBreakerService,
  budgetMs?: number,
): Promise<MultiApiCallSummary> => {
  const fanoutStartedAt = Date.now();
  const perStoreTimeoutMs =
    typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
      ? timeout
      : getStoreScraperTimeoutMs();
  const overallBudgetMs =
    typeof budgetMs === 'number' && Number.isFinite(budgetMs) && budgetMs > 0
      ? budgetMs
      : getSearchFanoutBudgetMs();

  if (!apiList || apiList.length === 0) {
    return {
      resultsByStore: [],
      outcomes: [],
      failedStores: [],
      timedOutStores: [],
      slowestStore: null,
      slowestStoreMs: 0,
      fanoutMs: 0,
      healthyStoreCount: 0,
      allStoresFailed: false,
    };
  }

  const effectivePerStoreMs = Math.min(perStoreTimeoutMs, overallBudgetMs);
  const completedOutcomes = new Array<StoreCallOutcome | undefined>(
    apiList.length,
  );
  const controllers: Array<AbortController | undefined> = new Array<
    AbortController | undefined
  >(apiList.length);
  const timers: Array<ReturnType<typeof setTimeout> | undefined> = new Array<
    ReturnType<typeof setTimeout> | undefined
  >(apiList.length);

  let budgetExceeded = false;

  const storePromises = apiList.map(
    async ({ name, service }, index): Promise<StoreCallOutcome> => {
      if (circuitBreaker && !circuitBreaker.canRequest(name)) {
        Logger.warn(`Skipping [${name}] API — circuit breaker is OPEN`);
        const skipped: StoreCallOutcome = {
          name,
          books: [],
          ok: false,
          skippedByCircuit: true,
          timedOut: false,
          latencyMs: 0,
          errorMessage: 'Circuit breaker OPEN',
        };
        completedOutcomes[index] = skipped;
        return skipped;
      }

      const start = Date.now();
      const controller = new AbortController();
      controllers[index] = controller;

      const timeoutPromise = new Promise<never>((_, reject) => {
        timers[index] = setTimeout(() => {
          controller.abort();
          const err = new Error(
            `${name} API timed out after ${effectivePerStoreMs}ms`,
          );
          err.name = 'TimeoutError';
          reject(err);
        }, effectivePerStoreMs);
      });

      try {
        const invokeSearch = (): Promise<IBookInfo[]> => {
          const fn = service.search.bind(service) as (
            q: string,
            signal?: AbortSignal,
          ) => Promise<IBookInfo[]>;
          return service.search.length >= 2
            ? fn(query, controller.signal)
            : fn(query);
        };

        const result = await Promise.race([
          runWithHttpAbortSignal(controller.signal, invokeSearch),
          timeoutPromise,
        ]);

        const rawBooks = Array.isArray(result) ? result : [];
        const books = rawBooks.map((book) => ({
          ...book,
          format: canonicalFormatToCode(classifyOfferFormat(book)),
        }));
        circuitBreaker?.recordSuccess(name);
        const okOutcome: StoreCallOutcome = {
          name,
          books,
          ok: true,
          skippedByCircuit: false,
          timedOut: false,
          latencyMs: Date.now() - start,
        };
        if (!budgetExceeded) {
          completedOutcomes[index] = okOutcome;
        }
        return okOutcome;
      } catch (error) {
        const timedOut =
          controller.signal.aborted || isTimeoutOrAbortError(error);
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        const statusCode = extractHttpStatus(error);
        circuitBreaker?.recordFailure(name, error);
        if (timedOut) {
          Logger.warn(
            `[${name}] API timed out after ${Date.now() - start}ms (limit ${effectivePerStoreMs}ms)`,
          );
        } else {
          Logger.error(`Error calling ${name} API:`, errorMessage);
        }
        const failOutcome: StoreCallOutcome = {
          name,
          books: [],
          ok: false,
          skippedByCircuit: false,
          timedOut,
          latencyMs: Date.now() - start,
          statusCode,
          errorMessage,
        };
        if (!budgetExceeded) {
          completedOutcomes[index] = failOutcome;
        }
        return failOutcome;
      } finally {
        const timer = timers[index];
        if (timer) {
          clearTimeout(timer);
          timers[index] = undefined;
        }
      }
    },
  );

  // Enforce the overall fan-out time budget so stragglers never stall the batch.
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const allSettledPromise = Promise.allSettled(storePromises);
  const budgetPromise = new Promise<'budget_exceeded'>((resolve) => {
    budgetTimer = setTimeout(() => {
      budgetExceeded = true;
      for (let i = 0; i < controllers.length; i += 1) {
        if (!completedOutcomes[i] && controllers[i]) {
          controllers[i]?.abort();
        }
        if (timers[i]) {
          clearTimeout(timers[i]);
          timers[i] = undefined;
        }
      }
      resolve('budget_exceeded');
    }, overallBudgetMs);
  });

  try {
    await Promise.race([allSettledPromise, budgetPromise]);
  } finally {
    if (budgetTimer) {
      clearTimeout(budgetTimer);
    }
    for (let i = 0; i < timers.length; i += 1) {
      if (timers[i]) {
        clearTimeout(timers[i]);
        timers[i] = undefined;
      }
    }
  }

  const fanoutMs = Date.now() - fanoutStartedAt;
  const outcomes: StoreCallOutcome[] = apiList.map(({ name }, index) => {
    const existing = completedOutcomes[index];
    if (existing) {
      return existing;
    }
    circuitBreaker?.recordFailure(
      name,
      new Error(`${name} exceeded fan-out budget (${overallBudgetMs}ms)`),
    );
    Logger.warn(
      `[${name}] API aborted by overall fan-out budget (${overallBudgetMs}ms)`,
    );
    return {
      name,
      books: [],
      ok: false,
      skippedByCircuit: false,
      timedOut: true,
      latencyMs: fanoutMs,
      errorMessage: `${name} API exceeded fan-out budget (${overallBudgetMs}ms)`,
    };
  });

  const failedStores = outcomes.filter((o) => !o.ok).map((o) => o.name);
  const timedOutStores = outcomes.filter((o) => o.timedOut).map((o) => o.name);
  const healthyStoreCount = outcomes.filter((o) => o.ok).length;

  let slowestStore: string | null = null;
  let slowestStoreMs = -1;
  for (const outcome of outcomes) {
    if (outcome.skippedByCircuit) continue;
    if (outcome.latencyMs > slowestStoreMs) {
      slowestStoreMs = outcome.latencyMs;
      slowestStore = outcome.name;
    }
  }

  return {
    resultsByStore: outcomes.map((o) => o.books),
    outcomes,
    failedStores,
    timedOutStores,
    slowestStore,
    slowestStoreMs: slowestStoreMs >= 0 ? slowestStoreMs : 0,
    fanoutMs,
    healthyStoreCount,
    allStoresFailed: apiList.length > 0 && healthyStoreCount === 0,
  };
};

export const callMultipleAPIs = async (
  query: string,
  apiList: ApiCall[],
  timeout?: number,
  circuitBreaker?: StoreCircuitBreakerService,
  budgetMs?: number,
): Promise<IBookInfo[][]> => {
  const summary = await callMultipleAPIsWithMeta(
    query,
    apiList,
    timeout,
    circuitBreaker,
    budgetMs,
  );
  return summary.resultsByStore;
};

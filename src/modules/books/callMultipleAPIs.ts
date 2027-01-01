import { type ApiCall } from '../interfaces/services.type';
import { API_TIMEOUT } from '../constants/api-timeout';
import { Logger } from '@nestjs/common';
import { type IBookInfo } from '../../common/interfaces/api/book.info';
import { type StoreCircuitBreakerService } from '../resilience/circuit-breaker.service';
import { extractHttpStatus } from '../../common/http/resilient-http.config';
import {
  canonicalFormatToCode,
  classifyOfferFormat,
} from '../utils/offer-format.util';

export interface StoreCallOutcome {
  name: string;
  books: IBookInfo[];
  ok: boolean;
  skippedByCircuit: boolean;
  latencyMs: number;
  statusCode?: number;
  errorMessage?: string;
}

export interface MultiApiCallSummary {
  resultsByStore: IBookInfo[][];
  outcomes: StoreCallOutcome[];
  failedStores: string[];
  healthyStoreCount: number;
  allStoresFailed: boolean;
}

export const callMultipleAPIsWithMeta = async (
  query: string,
  apiList: ApiCall[],
  timeout: number = API_TIMEOUT,
  circuitBreaker?: StoreCircuitBreakerService,
): Promise<MultiApiCallSummary> => {
  const outcomes: StoreCallOutcome[] = await Promise.all(
    apiList.map(async ({ name, service }): Promise<StoreCallOutcome> => {
      if (circuitBreaker && !circuitBreaker.canRequest(name)) {
        Logger.warn(`Skipping [${name}] API — circuit breaker is OPEN`);
        return {
          name,
          books: [],
          ok: false,
          skippedByCircuit: true,
          latencyMs: 0,
          errorMessage: 'Circuit breaker OPEN',
        };
      }

      const start = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${name} API timed out after ${timeout}ms`)),
          timeout,
        );
      });

      try {
        const result = await Promise.race([
          service.search(query),
          timeoutPromise,
        ]);
        const rawBooks = Array.isArray(result) ? result : [];
        const books = rawBooks.map((book) => ({
          ...book,
          format: canonicalFormatToCode(classifyOfferFormat(book)),
        }));
        circuitBreaker?.recordSuccess(name);
        return {
          name,
          books,
          ok: true,
          skippedByCircuit: false,
          latencyMs: Date.now() - start,
        };
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        const statusCode = extractHttpStatus(error);
        circuitBreaker?.recordFailure(name, error);
        Logger.error(`Error calling ${name} API:`, errorMessage);
        return {
          name,
          books: [],
          ok: false,
          skippedByCircuit: false,
          latencyMs: Date.now() - start,
          statusCode,
          errorMessage,
        };
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    }),
  );

  const failedStores = outcomes.filter((o) => !o.ok).map((o) => o.name);
  const healthyStoreCount = outcomes.filter((o) => o.ok).length;

  return {
    resultsByStore: outcomes.map((o) => o.books),
    outcomes,
    failedStores,
    healthyStoreCount,
    allStoresFailed: apiList.length > 0 && healthyStoreCount === 0,
  };
};

export const callMultipleAPIs = async (
  query: string,
  apiList: ApiCall[],
  timeout: number = API_TIMEOUT,
  circuitBreaker?: StoreCircuitBreakerService,
): Promise<IBookInfo[][]> => {
  const summary = await callMultipleAPIsWithMeta(
    query,
    apiList,
    timeout,
    circuitBreaker,
  );
  return summary.resultsByStore;
};

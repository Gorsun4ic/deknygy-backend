import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { extractHttpStatus } from '../../common/http/resilient-http.config';

export const CIRCUIT_BREAKER_OPTIONS = 'CIRCUIT_BREAKER_OPTIONS';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface StoreCircuitStatus {
  store: string;
  state: CircuitState;
  consecutiveFailures: number;
  lastFailureAt: number | null;
  lastErrorStatus?: number;
  lastErrorMessage?: string;
  openedAt: number | null;
  cooldownRemainingMs: number;
}

export interface CircuitBreakerOptions {
  failureThreshold: number;
  cooldownMs: number;
  nowFn?: () => number;
}

const CIRCUIT_TRIP_STATUSES = new Set([403, 429, 500, 502, 503, 504]);

@Injectable()
export class StoreCircuitBreakerService {
  private readonly logger = new Logger(StoreCircuitBreakerService.name);
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly nowFn: () => number;

  private readonly states = new Map<
    string,
    {
      state: CircuitState;
      consecutiveFailures: number;
      lastFailureAt: number | null;
      lastErrorStatus?: number;
      lastErrorMessage?: string;
      openedAt: number | null;
    }
  >();

  constructor(
    @Optional()
    @Inject(CIRCUIT_BREAKER_OPTIONS)
    options?: Partial<CircuitBreakerOptions>,
  ) {
    this.failureThreshold =
      options?.failureThreshold ??
      (Number(process.env.CIRCUIT_BREAKER_THRESHOLD) || 3);
    this.cooldownMs =
      options?.cooldownMs ??
      (Number(process.env.CIRCUIT_BREAKER_COOLDOWN_MS) || 5 * 60 * 1000);
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  private getOrInit(store: string) {
    let entry = this.states.get(store);
    if (!entry) {
      entry = {
        state: 'CLOSED',
        consecutiveFailures: 0,
        lastFailureAt: null,
        openedAt: null,
      };
      this.states.set(store, entry);
    }
    return entry;
  }

  canRequest(store: string): boolean {
    const entry = this.getOrInit(store);
    if (entry.state === 'CLOSED') {
      return true;
    }

    if (entry.state === 'OPEN' && entry.openedAt !== null) {
      const elapsed = this.nowFn() - entry.openedAt;
      if (elapsed >= this.cooldownMs) {
        entry.state = 'HALF_OPEN';
        this.logger.log(
          `Circuit for [${store}] transitioned OPEN -> HALF_OPEN after ${elapsed}ms cooldown`,
        );
        return true;
      }
      return false;
    }

    return true;
  }

  isOpen(store: string): boolean {
    return !this.canRequest(store);
  }

  recordSuccess(store: string): void {
    const entry = this.getOrInit(store);
    if (entry.state !== 'CLOSED' || entry.consecutiveFailures > 0) {
      this.logger.log(`Circuit for [${store}] recovered -> CLOSED`);
    }
    entry.state = 'CLOSED';
    entry.consecutiveFailures = 0;
    entry.openedAt = null;
    entry.lastErrorStatus = undefined;
    entry.lastErrorMessage = undefined;
  }

  recordFailure(store: string, error: unknown): void {
    const entry = this.getOrInit(store);
    const now = this.nowFn();
    const status = extractHttpStatus(error);
    const message = error instanceof Error ? error.message : String(error);

    const isTrippableStatus =
      status === undefined || CIRCUIT_TRIP_STATUSES.has(status);
    if (!isTrippableStatus) {
      return;
    }

    entry.consecutiveFailures += 1;
    entry.lastFailureAt = now;
    entry.lastErrorStatus = status;
    entry.lastErrorMessage = message.slice(0, 300);

    if (
      entry.state === 'HALF_OPEN' ||
      entry.consecutiveFailures >= this.failureThreshold
    ) {
      if (entry.state !== 'OPEN') {
        this.logger.warn(
          `Circuit for [${store}] tripped OPEN after ${entry.consecutiveFailures} failures (status=${status ?? 'timeout/network'}): ${entry.lastErrorMessage}`,
        );
      }
      entry.state = 'OPEN';
      entry.openedAt = now;
    }
  }

  getStatus(store: string): StoreCircuitStatus {
    const entry = this.getOrInit(store);
    let effectiveState = entry.state;
    let cooldownRemainingMs = 0;
    if (entry.state === 'OPEN' && entry.openedAt !== null) {
      const remaining = this.cooldownMs - (this.nowFn() - entry.openedAt);
      if (remaining <= 0) {
        effectiveState = 'HALF_OPEN';
        cooldownRemainingMs = 0;
      } else {
        cooldownRemainingMs = remaining;
      }
    }

    return {
      store,
      state: effectiveState,
      consecutiveFailures: entry.consecutiveFailures,
      lastFailureAt: entry.lastFailureAt,
      lastErrorStatus: entry.lastErrorStatus,
      lastErrorMessage: entry.lastErrorMessage,
      openedAt: entry.openedAt,
      cooldownRemainingMs,
    };
  }

  getAllStatuses(): StoreCircuitStatus[] {
    return Array.from(this.states.keys()).map((store) => this.getStatus(store));
  }

  reset(store?: string): void {
    if (store) {
      this.states.delete(store);
    } else {
      this.states.clear();
    }
  }
}

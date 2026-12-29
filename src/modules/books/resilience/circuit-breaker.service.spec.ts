import { StoreCircuitBreakerService } from './circuit-breaker.service';

describe('StoreCircuitBreakerService', () => {
  let now: number;
  let breaker: StoreCircuitBreakerService;

  beforeEach(() => {
    now = 1_700_000_000_000;
    breaker = new StoreCircuitBreakerService({
      failureThreshold: 3,
      cooldownMs: 60_000,
      nowFn: () => now,
    });
  });

  it('starts CLOSED and allows requests', () => {
    expect(breaker.canRequest('Yakaboo')).toBe(true);
    expect(breaker.getStatus('Yakaboo').state).toBe('CLOSED');
  });

  it('trips OPEN after N consecutive 403/429/5xx failures and blocks requests during cooldown', () => {
    const err403 = Object.assign(new Error('Forbidden'), {
      response: { status: 403 },
    });

    breaker.recordFailure('Yakaboo', err403);
    breaker.recordFailure('Yakaboo', err403);
    expect(breaker.canRequest('Yakaboo')).toBe(true);

    breaker.recordFailure('Yakaboo', err403);
    expect(breaker.canRequest('Yakaboo')).toBe(false);
    expect(breaker.isOpen('Yakaboo')).toBe(true);
    expect(breaker.getStatus('Yakaboo')).toMatchObject({
      store: 'Yakaboo',
      state: 'OPEN',
      consecutiveFailures: 3,
      lastErrorStatus: 403,
    });

    // Other stores remain unaffected
    expect(breaker.canRequest('KSD')).toBe(true);
    expect(breaker.canRequest('BookYe')).toBe(true);
  });

  it('does not trip on 404 or 400 client errors', () => {
    const err404 = Object.assign(new Error('Not Found'), {
      response: { status: 404 },
    });
    for (let i = 0; i < 5; i++) {
      breaker.recordFailure('KSD', err404);
    }
    expect(breaker.canRequest('KSD')).toBe(true);
    expect(breaker.getStatus('KSD').consecutiveFailures).toBe(0);
  });

  it('transitions OPEN -> HALF_OPEN after cooldown and recovers to CLOSED on success', () => {
    const err503 = Object.assign(new Error('Service Unavailable'), {
      response: { status: 503 },
    });
    breaker.recordFailure('Yakaboo', err503);
    breaker.recordFailure('Yakaboo', err503);
    breaker.recordFailure('Yakaboo', err503);
    expect(breaker.canRequest('Yakaboo')).toBe(false);

    // Advance past cooldown
    now += 61_000;
    expect(breaker.canRequest('Yakaboo')).toBe(true);
    expect(breaker.getStatus('Yakaboo').state).toBe('HALF_OPEN');

    breaker.recordSuccess('Yakaboo');
    expect(breaker.getStatus('Yakaboo')).toMatchObject({
      state: 'CLOSED',
      consecutiveFailures: 0,
    });
  });

  it('immediately re-opens if a HALF_OPEN probe fails', () => {
    const err429 = Object.assign(new Error('Too Many Requests'), {
      response: { status: 429 },
    });
    breaker.recordFailure('Vivat', err429);
    breaker.recordFailure('Vivat', err429);
    breaker.recordFailure('Vivat', err429);

    now += 65_000;
    expect(breaker.canRequest('Vivat')).toBe(true);

    breaker.recordFailure('Vivat', err429);
    expect(breaker.canRequest('Vivat')).toBe(false);
    expect(breaker.getStatus('Vivat').state).toBe('OPEN');
  });
});

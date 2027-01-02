import { Logger } from '@nestjs/common';
import { BooksService } from './books.service';
import { callMultipleAPIsWithMeta } from './lib/callMultipleAPIs';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { getActiveHttpAbortSignal } from '../common/http/resilient-http.config';
import { type IBookInfo } from '../common/interfaces/api/book.info';
import { type IBookGroupResult } from './interfaces/book.group';
import { type ApiCall } from './interfaces/services.type';

function createEmptyStoreMock() {
  return { search: jest.fn().mockResolvedValue([]) };
}

function makeBook(
  store: string,
  title: string,
  author: string,
  price: number,
  slug: string,
  extra?: Partial<IBookInfo>,
): IBookInfo {
  return {
    title,
    author,
    price,
    link: `https://${store.toLowerCase()}.ua/book/${slug}`,
    store,
    available: true,
    format: 1,
    ...extra,
  };
}

describe('Search latency optimization (Redis response cache, strict timeouts, non-blocking persistence)', () => {
  const originalEnv = { ...process.env };
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  let yakabooMock: {
    search: jest.Mock;
    searchByAuthor: jest.Mock;
    searchByIsbn: jest.Mock;
  };
  let ksdMock: { search: jest.Mock };
  let bookYeMock: { search: jest.Mock };
  let vivatMock: { search: jest.Mock };
  let nashFormatMock: { search: jest.Mock };
  let redisMock: {
    checkRateLimit: jest.Mock;
    getRemainingRequests: jest.Mock;
    get: jest.Mock;
    set: jest.Mock;
  };
  let booksRepoMock: {
    getOrCreateQueryId: jest.Mock;
    saveBooks: jest.Mock;
    findBookIdsByLinks: jest.Mock;
  };
  let searchLogMock: {
    logSearch: jest.Mock;
    logUnsuccessfulSearch: jest.Mock;
  };
  let catalogCacheMock: {
    findFreshBooks: jest.Mock;
    findCatalogCoverage: jest.Mock;
    findFallbackForStores: jest.Mock;
    findAnyCachedBooks: jest.Mock;
    indexBooks: jest.Mock;
  };
  let logger: Logger;
  let logSpy: jest.SpyInstance;
  let booksService: BooksService;

  const scheduleCancellableDelay = (
    ms: number,
    signal?: AbortSignal,
  ): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
        return;
      }

      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      activeTimers.add(timer);

      const onAbort = () => {
        clearTimeout(timer);
        activeTimers.delete(timer);
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };

      signal?.addEventListener('abort', onAbort, { once: true });
    });

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.STORE_SCRAPER_TIMEOUT_MS;
    delete process.env.SEARCH_FANOUT_BUDGET_MS;
    delete process.env.SEARCH_CACHE_TTL_SECONDS;
    delete process.env.FRESH_OFFER_TTL_HOURS;

    yakabooMock = {
      search: jest.fn().mockResolvedValue([]),
      searchByAuthor: jest.fn().mockResolvedValue([]),
      searchByIsbn: jest.fn().mockResolvedValue([]),
    };
    ksdMock = { search: jest.fn().mockResolvedValue([]) };
    bookYeMock = { search: jest.fn().mockResolvedValue([]) };
    vivatMock = { search: jest.fn().mockResolvedValue([]) };
    nashFormatMock = { search: jest.fn().mockResolvedValue([]) };

    redisMock = {
      checkRateLimit: jest.fn().mockResolvedValue(true),
      getRemainingRequests: jest.fn().mockResolvedValue(19),
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
    };
    booksRepoMock = {
      getOrCreateQueryId: jest.fn().mockResolvedValue(42),
      saveBooks: jest.fn().mockResolvedValue(undefined),
      findBookIdsByLinks: jest
        .fn()
        .mockResolvedValue(new Map<string, number>()),
    };
    searchLogMock = {
      logSearch: jest.fn().mockResolvedValue({ id: 1 }),
      logUnsuccessfulSearch: jest.fn().mockResolvedValue({ id: 2 }),
    };
    catalogCacheMock = {
      findFreshBooks: jest.fn().mockResolvedValue([]),
      findCatalogCoverage: jest.fn().mockResolvedValue({
        fresh: [],
        all: [],
        hasFreshQuerySnapshot: false,
      }),
      findFallbackForStores: jest.fn().mockResolvedValue([]),
      findAnyCachedBooks: jest.fn().mockResolvedValue([]),
      indexBooks: jest.fn().mockResolvedValue(undefined),
    };

    const circuitBreaker = new StoreCircuitBreakerService({
      failureThreshold: 3,
      cooldownMs: 60_000,
    });

    logger = new Logger('SearchLatencySpec');
    logSpy = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);

    booksService = new BooksService(
      yakabooMock as never, // Yakaboo
      nashFormatMock as never, // Nashformat
      createEmptyStoreMock() as never, // Apriori
      vivatMock as never, // Vivat
      createEmptyStoreMock() as never, // Stary Lev
      createEmptyStoreMock() as never, // Megogo
      createEmptyStoreMock() as never, // Laboratory
      ksdMock as never, // KSD
      createEmptyStoreMock() as never, // ReadEat
      bookYeMock as never, // BookYe
      createEmptyStoreMock() as never, // Knygoland
      createEmptyStoreMock() as never, // Ridnamova
      createEmptyStoreMock() as never, // Arthuss
      logger,
      redisMock as never,
      booksRepoMock as never,
      searchLogMock as never,
      { logCache: jest.fn() } as never,
      circuitBreaker,
      catalogCacheMock as never,
    );
  });

  afterEach(() => {
    for (const timer of activeTimers) {
      clearTimeout(timer);
    }
    activeTimers.clear();
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('returns immediately on Redis cache hit with valid Book.ids without calling PostgreSQL or store adapters', async () => {
    const cachedBook = makeBook(
      'KSD',
      'Холодний Яр',
      'Юрій Горліс-Горський',
      350,
      'kholodnyi-yar',
      { id: '901' },
    );
    const cachedResponse: IBookGroupResult[] = [
      {
        'Холодний Яр — Юрій Горліс-Горський': {
          id: '901',
          similarity: 1,
          books: {
            1: [cachedBook],
            2: [],
            3: [],
          },
        },
      },
    ];

    redisMock.get.mockImplementation((key: string) =>
      Promise.resolve(
        key === 'search:v1:холодний яр' ? JSON.stringify(cachedResponse) : null,
      ),
    );

    const startedAt = Date.now();
    const results = await booksService.searchBook(
      BigInt(123456),
      'Холодний Яр',
      { skipAnalytics: true },
    );
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(200);
    expect(results).toHaveLength(1);
    const firstGroup = Object.values(results[0])[0];
    expect(firstGroup.books[1][0].id).toBe('901');

    // Zero PostgreSQL calls
    expect(booksRepoMock.getOrCreateQueryId).not.toHaveBeenCalled();
    expect(booksRepoMock.findBookIdsByLinks).not.toHaveBeenCalled();
    expect(booksRepoMock.saveBooks).not.toHaveBeenCalled();
    expect(catalogCacheMock.findCatalogCoverage).not.toHaveBeenCalled();
    expect(catalogCacheMock.findFreshBooks).not.toHaveBeenCalled();

    // Zero external bookstore calls
    expect(ksdMock.search).not.toHaveBeenCalled();
    expect(bookYeMock.search).not.toHaveBeenCalled();
    expect(vivatMock.search).not.toHaveBeenCalled();
    expect(yakabooMock.search).not.toHaveBeenCalled();

    // Structured latency log emitted cleanly
    const latencyLog = logSpy.mock.calls
      .map((args: unknown[]) => String(args[0]))
      .find((msg) => msg.includes('[SEARCH_LATENCY]'));
    expect(latencyLog).toBeDefined();
    expect(latencyLog).toContain('cache_hit=true');
    expect(latencyLog).toContain('db_ms=0');
    expect(latencyLog).toContain('fanout_ms=0');
    expect(latencyLog).toContain('timed_out_stores=[]');
  });

  it('bypasses Redis response cache when bypassCache=true is passed', async () => {
    const staleCached: IBookGroupResult[] = [
      {
        'Холодний Яр — Юрій Горліс-Горський': {
          id: '11',
          similarity: 1,
          books: {
            1: [
              makeBook(
                'KSD',
                'Холодний Яр',
                'Юрій Горліс-Горський',
                999,
                'stale-cached',
                { id: '11' },
              ),
            ],
            2: [],
            3: [],
          },
        },
      },
    ];
    redisMock.get.mockResolvedValue(JSON.stringify(staleCached));

    const liveBook = makeBook(
      'BookYe',
      'Холодний Яр',
      'Юрій Горліс-Горський',
      310,
      'live-fresh',
    );
    bookYeMock.search.mockResolvedValue([liveBook]);
    booksRepoMock.findBookIdsByLinks.mockResolvedValue(
      new Map([[liveBook.link, 555]]),
    );

    const results = await booksService.searchBook(
      BigInt(123456),
      'Холодний Яр',
      { bypassCache: true, skipAnalytics: true },
    );

    expect(redisMock.get).not.toHaveBeenCalled();
    expect(bookYeMock.search).toHaveBeenCalled();
    const firstGroup = Object.values(results[0])[0];
    expect(firstGroup.books[1][0].price).toBe(310);
    expect(firstGroup.books[1][0].id).toBe('555');
  });

  it('does not cache responses missing valid Book.ids and warms Redis once background persistence finishes', async () => {
    process.env.SEARCH_CACHE_TTL_SECONDS = '1800';
    const liveBook = makeBook(
      'KSD',
      'Холодний Яр',
      'Юрій Горліс-Горський',
      340,
      'new-book',
    );
    ksdMock.search.mockResolvedValue([liveBook]);

    let resolveSave!: () => void;
    const savePromise = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    booksRepoMock.saveBooks.mockReturnValue(savePromise);

    // First lookup before background persistence finishes -> no Book.id yet.
    // Second lookup after background persistence finishes -> persisted Book.id 777.
    booksRepoMock.findBookIdsByLinks
      .mockResolvedValueOnce(new Map<string, number>())
      .mockResolvedValueOnce(new Map<string, number>([[liveBook.link, 777]]));

    const results = await booksService.searchBook(
      BigInt(123456),
      'Холодний Яр',
      { skipAnalytics: true },
    );

    expect(results).toHaveLength(1);
    // Must NOT cache the ID-less response prematurely
    expect(redisMock.set).not.toHaveBeenCalled();

    // Complete background persistence and flush microtasks
    resolveSave();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(redisMock.set).toHaveBeenCalledTimes(1);
    const [cacheKey, serializedPayload, ttlSeconds] = redisMock.set.mock
      .calls[0] as [string, string, number];
    expect(cacheKey).toBe('search:v1:холодний яр');
    expect(ttlSeconds).toBe(1800);

    const cachedGroups = JSON.parse(serializedPayload) as IBookGroupResult[];
    const cachedOffer = Object.values(cachedGroups[0])[0].books[1][0];
    expect(cachedOffer.id).toBe('777');
  });

  it('completes within the ~3.5s per-store timeout and returns 3 fast stores (500ms) when 1 store hangs for 10s', async () => {
    const ksdBook = makeBook(
      'KSD',
      'Холодний Яр',
      'Юрій Горліс-Горський',
      320,
      'ksd-ky',
    );
    const bookYeBook = makeBook(
      'BookYe',
      'Холодний Яр',
      'Юрій Горліс-Горський',
      335,
      'bookye-ky',
    );
    const vivatBook = makeBook(
      'Vivat',
      'Холодний Яр',
      'Юрій Горліс-Горський',
      345,
      'vivat-ky',
    );

    ksdMock.search.mockImplementation(async () => {
      await scheduleCancellableDelay(500, getActiveHttpAbortSignal());
      return [ksdBook];
    });
    bookYeMock.search.mockImplementation(async () => {
      await scheduleCancellableDelay(500, getActiveHttpAbortSignal());
      return [bookYeBook];
    });
    vivatMock.search.mockImplementation(async () => {
      await scheduleCancellableDelay(500, getActiveHttpAbortSignal());
      return [vivatBook];
    });
    nashFormatMock.search.mockImplementation(async () => {
      await scheduleCancellableDelay(10_000, getActiveHttpAbortSignal());
      return [
        makeBook(
          'NashFormat',
          'Холодний Яр',
          'Юрій Горліс-Горський',
          360,
          'nf-late',
        ),
      ];
    });

    booksRepoMock.findBookIdsByLinks.mockResolvedValue(
      new Map([
        [ksdBook.link, 101],
        [bookYeBook.link, 102],
        [vivatBook.link, 103],
      ]),
    );

    const startedAt = Date.now();
    const results = await booksService.searchBook(
      BigInt(123456),
      'Холодний Яр',
      { skipAnalytics: true },
    );
    const elapsedMs = Date.now() - startedAt;

    // Default STORE_SCRAPER_TIMEOUT_MS=3500, must complete well under 5s (not 10s!)
    expect(elapsedMs).toBeGreaterThanOrEqual(3400);
    expect(elapsedMs).toBeLessThan(4500);

    // All 3 fast stores' offers returned cleanly without throwing a 500
    const allReturnedOffers: IBookInfo[] = results.flatMap((group) =>
      Object.values(group).flatMap((entry) => [
        ...entry.books[1],
        ...entry.books[2],
        ...entry.books[3],
      ]),
    );
    const returnedStores = allReturnedOffers.map((o) => o.store).sort();
    expect(returnedStores).toEqual(['BookYe', 'KSD', 'Vivat']);

    // timed_out_stores logged cleanly in structured latency line
    const latencyLog = logSpy.mock.calls
      .map((args: unknown[]) => String(args[0]))
      .find((msg) => msg.includes('[SEARCH_LATENCY]'));
    expect(latencyLog).toBeDefined();
    expect(latencyLog).toContain('cache_hit=false');
    expect(latencyLog).toContain('timed_out_stores=[Nashformat]');
    expect(latencyLog).toContain('slowest_store=Nashformat');
  }, 10_000);

  it('enforces overall SEARCH_FANOUT_BUDGET_MS and aborts stragglers cleanly in callMultipleAPIsWithMeta', async () => {
    let stragglerAborted = false;
    const fastBook = makeBook(
      'KSD',
      'Місто',
      'Валерʼян Підмогильний',
      280,
      'm',
    );

    const calls: ApiCall[] = [
      {
        name: 'KSD',
        service: {
          search: async () => {
            await scheduleCancellableDelay(40, getActiveHttpAbortSignal());
            return [fastBook];
          },
        },
      },
      {
        name: 'SlowStore',
        service: {
          search: async (_query: string, signal?: AbortSignal) => {
            signal?.addEventListener(
              'abort',
              () => {
                stragglerAborted = true;
              },
              { once: true },
            );
            await scheduleCancellableDelay(5000, signal);
            return [];
          },
        },
      },
    ];

    const startedAt = Date.now();
    const summary = await callMultipleAPIsWithMeta(
      'Місто',
      calls,
      3500, // per-store timeout higher than overall budget
      undefined,
      250, // overall fan-out budget cap
    );
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(700);
    expect(stragglerAborted).toBe(true);
    const collectedBooks = summary.resultsByStore.flat();
    expect(collectedBooks).toHaveLength(1);
    expect(collectedBooks[0].store).toBe('KSD');
    expect(summary.timedOutStores).toEqual(['SlowStore']);
    expect(summary.failedStores).toEqual(['SlowStore']);
    expect(summary.slowestStore).toBe('SlowStore');
  });

  it('does not block HTTP search response on slow saveBooks or analytics writes', async () => {
    const fastBook = makeBook(
      'KSD',
      'Сад Гетсиманський',
      'Іван Багряний',
      290,
      'sad',
    );
    ksdMock.search.mockResolvedValue([fastBook]);
    booksRepoMock.findBookIdsByLinks.mockResolvedValue(
      new Map([[fastBook.link, 301]]),
    );

    // Simulate slow DB writes (1.5s each)
    booksRepoMock.saveBooks.mockImplementation(() =>
      scheduleCancellableDelay(1500),
    );
    searchLogMock.logSearch.mockImplementation(async () => {
      await scheduleCancellableDelay(1500);
      return { id: 99 };
    });

    const startedAt = Date.now();
    const results = await booksService.searchBook(
      BigInt(987654),
      'Сад Гетсиманський',
    );
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(350);
    expect(results).toHaveLength(1);
    // Background writes were still initiated
    expect(booksRepoMock.saveBooks).toHaveBeenCalledTimes(1);
    expect(searchLogMock.logSearch).toHaveBeenCalledTimes(1);
  });

  it('serves fresh multi-store DB hits (>= 3 stores within FRESH_OFFER_TTL_HOURS) without blocking on live scraping', async () => {
    const freshBooks = [
      makeBook('KSD', 'Тигролови', 'Іван Багряний', 260, 't-ksd', { id: '1' }),
      makeBook('BookYe', 'Тигролови', 'Іван Багряний', 275, 't-ye', {
        id: '2',
      }),
      makeBook('Vivat', 'Тигролови', 'Іван Багряний', 290, 't-vivat', {
        id: '3',
      }),
    ];
    const staleBook = makeBook(
      'NashFormat',
      'Тигролови',
      'Іван Багряний',
      310,
      't-nf',
    );

    catalogCacheMock.findCatalogCoverage.mockResolvedValue({
      fresh: freshBooks,
      all: [...freshBooks, staleBook],
      hasFreshQuerySnapshot: false,
    });
    booksRepoMock.findBookIdsByLinks.mockResolvedValue(
      new Map([
        [freshBooks[0].link, 1],
        [freshBooks[1].link, 2],
        [freshBooks[2].link, 3],
      ]),
    );

    const startedAt = Date.now();
    const results = await booksService.searchBook(BigInt(123456), 'Тигролови', {
      skipAnalytics: true,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(200);
    expect(results).toHaveLength(1);
    // Live store adapters were NOT called on critical path
    expect(ksdMock.search).not.toHaveBeenCalled();
    expect(bookYeMock.search).not.toHaveBeenCalled();
    expect(vivatMock.search).not.toHaveBeenCalled();
    expect(nashFormatMock.search).not.toHaveBeenCalled();

    const latencyLog = logSpy.mock.calls
      .map((args: unknown[]) => String(args[0]))
      .find((msg) => msg.includes('[SEARCH_LATENCY]'));
    expect(latencyLog).toBeDefined();
    expect(latencyLog).toContain('cache_hit=false');
    expect(latencyLog).toContain('fanout_ms=0');
  });
});

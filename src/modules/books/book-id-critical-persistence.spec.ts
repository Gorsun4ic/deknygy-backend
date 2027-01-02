import { Logger } from '@nestjs/common';
import { BooksRepository } from './books.repository';
import { BooksService } from './books.service';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { type IBookInfo } from '../common/interfaces/api/book.info';
import { type IBookGroupResult } from './interfaces/book.group';

function createEmptyStoreMock() {
  return { search: jest.fn().mockResolvedValue([]) };
}

function makeOffer(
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

function createInMemoryPrismaMock() {
  let nextStoreId = 1;
  let nextFormatId = 1;
  let nextBookId = 4201;

  const storesByTitle = new Map<string, number>();
  const formatsByTitle = new Map<string, number>();
  const booksByLink = new Map<string, { id: number; link: string }>();

  const store = {
    findMany: jest.fn(({ where }: { where: { title: { in: string[] } } }) =>
      Promise.resolve(
        where.title.in
          .filter((t) => storesByTitle.has(t))
          .map((t) => ({ id: storesByTitle.get(t)!, title: t })),
      ),
    ),
    createMany: jest.fn(({ data }: { data: Array<{ title: string }> }) => {
      let count = 0;
      for (const row of data) {
        if (!storesByTitle.has(row.title)) {
          storesByTitle.set(row.title, nextStoreId++);
          count += 1;
        }
      }
      return Promise.resolve({ count });
    }),
    upsert: jest.fn(({ where }: { where: { title: string } }) => {
      if (!storesByTitle.has(where.title)) {
        storesByTitle.set(where.title, nextStoreId++);
      }
      return Promise.resolve({
        id: storesByTitle.get(where.title)!,
        title: where.title,
      });
    }),
  };

  const format = {
    findMany: jest.fn(({ where }: { where: { title: { in: string[] } } }) =>
      Promise.resolve(
        where.title.in
          .filter((t) => formatsByTitle.has(t))
          .map((t) => ({ id: formatsByTitle.get(t)!, title: t })),
      ),
    ),
    createMany: jest.fn(({ data }: { data: Array<{ title: string }> }) => {
      let count = 0;
      for (const row of data) {
        if (!formatsByTitle.has(row.title)) {
          formatsByTitle.set(row.title, nextFormatId++);
          count += 1;
        }
      }
      return Promise.resolve({ count });
    }),
    upsert: jest.fn(({ where }: { where: { title: string } }) => {
      if (!formatsByTitle.has(where.title)) {
        formatsByTitle.set(where.title, nextFormatId++);
      }
      return Promise.resolve({
        id: formatsByTitle.get(where.title)!,
        title: where.title,
      });
    }),
  };

  const book = {
    findMany: jest.fn(({ where }: { where: { link?: { in: string[] } } }) => {
      const links = where?.link?.in ?? [];
      return Promise.resolve(
        links.filter((l) => booksByLink.has(l)).map((l) => booksByLink.get(l)!),
      );
    }),
    createMany: jest.fn(({ data }: { data: Array<{ link: string }> }) => {
      let count = 0;
      for (const row of data) {
        if (!booksByLink.has(row.link)) {
          booksByLink.set(row.link, { id: nextBookId++, link: row.link });
          count += 1;
        }
      }
      return Promise.resolve({ count });
    }),
    upsert: jest.fn(({ where }: { where: { link: string } }) => {
      if (!booksByLink.has(where.link)) {
        booksByLink.set(where.link, { id: nextBookId++, link: where.link });
      }
      return Promise.resolve(booksByLink.get(where.link)!);
    }),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  };

  const bookPrice = {
    create: jest.fn().mockResolvedValue({ id: 1 }),
  };

  return { store, format, book, bookPrice };
}

describe('Critical Book.id persistence vs non-blocking background writes & Redis cache guard', () => {
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  afterEach(() => {
    for (const timer of activeTimers) {
      clearTimeout(timer);
    }
    activeTimers.clear();
    jest.restoreAllMocks();
  });

  function buildBooksService(options: {
    booksRepository: unknown;
    ksdSearch?: jest.Mock;
    bookYeSearch?: jest.Mock;
    saveSearchLog?: jest.Mock;
  }) {
    const redisMock = {
      checkRateLimit: jest.fn().mockResolvedValue(true),
      getRemainingRequests: jest.fn().mockResolvedValue(19),
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
    };
    const searchLogMock = {
      logSearch:
        options.saveSearchLog ?? jest.fn().mockResolvedValue({ id: 1 }),
      logUnsuccessfulSearch: jest.fn().mockResolvedValue({ id: 2 }),
    };
    const catalogCacheMock = {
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
    const logger = new Logger('BookIdCriticalSpec');
    const warnSpy = jest
      .spyOn(logger, 'warn')
      .mockImplementation(() => undefined);
    jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);

    const booksService = new BooksService(
      {
        search: jest.fn().mockResolvedValue([]),
        searchByAuthor: jest.fn().mockResolvedValue([]),
        searchByIsbn: jest.fn().mockResolvedValue([]),
      } as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      { search: options.ksdSearch ?? jest.fn().mockResolvedValue([]) } as never,
      createEmptyStoreMock() as never,
      {
        search: options.bookYeSearch ?? jest.fn().mockResolvedValue([]),
      } as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      logger,
      redisMock as never,
      options.booksRepository as never,
      searchLogMock as never,
      { logCache: jest.fn() } as never,
      new StoreCircuitBreakerService(),
      catalogCacheMock as never,
    );

    return { booksService, redisMock, searchLogMock, warnSpy };
  }

  it('awaits minimal Book creation on a cold search and returns a non-null Book.id on the FIRST request (and caches only with valid IDs)', async () => {
    const prismaMock = createInMemoryPrismaMock();
    const repoLogger = new Logger('BooksRepoSpec');
    jest.spyOn(repoLogger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(repoLogger, 'error').mockImplementation(() => undefined);

    const realRepository = new BooksRepository(prismaMock as never, repoLogger);
    // Keep background saveBooks pending so we prove the ID came from fast critical ensureBookIds, not background saveBooks
    let releaseBackgroundSave!: () => void;
    const backgroundSaveDeferred = new Promise<never[]>((resolve) => {
      releaseBackgroundSave = () => resolve([]);
    });
    const saveBooksSpy = jest
      .spyOn(realRepository, 'saveBooks')
      .mockReturnValue(backgroundSaveDeferred);

    const ksdOffer = makeOffer(
      'KSD',
      'Місто',
      'Валерʼян Підмогильний',
      290,
      'misto-ksd',
    );
    const bookYeOffer = makeOffer(
      'BookYe',
      'Місто',
      'Валерʼян Підмогильний',
      315,
      'misto-bookye',
    );

    const { booksService, redisMock } = buildBooksService({
      booksRepository: realRepository,
      ksdSearch: jest.fn().mockResolvedValue([ksdOffer]),
      bookYeSearch: jest.fn().mockResolvedValue([bookYeOffer]),
    });

    const firstResponse = await booksService.searchBook(
      BigInt(123456),
      'Місто',
      { skipAnalytics: true },
    );

    // Non-null canonical Book.id returned on the very FIRST cold search
    expect(firstResponse).toHaveLength(1);
    const card = Object.values(firstResponse[0])[0];
    expect(card.id).toBe('4201');
    expect(card.books[1][0].id).toBe('4201');

    // Only minimal canonical Book row was created synchronously (1 batched createMany, ZERO BookPrice history writes)
    expect(prismaMock.book.createMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.bookPrice.create).not.toHaveBeenCalled();

    // Background saveBooks was still kicked off asynchronously
    expect(saveBooksSpy).toHaveBeenCalledTimes(1);

    // Redis cache was populated AFTER canonical Book.id was attached (never id: null)
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(redisMock.set).toHaveBeenCalledTimes(1);
    const [cacheKey, serialized] = redisMock.set.mock.calls[0] as [
      string,
      string,
    ];
    expect(cacheKey).toBe('search:v1:місто');
    const cachedGroups = JSON.parse(serialized) as IBookGroupResult[];
    expect(Object.values(cachedGroups[0])[0].id).toBe('4201');

    // Clean up deferred background promise
    releaseBackgroundSave();
  });

  it('returns non-null card.id on the first cold searchAsUser call as well', async () => {
    const prismaMock = createInMemoryPrismaMock();
    const repoLogger = new Logger('BooksRepoAsUserSpec');
    jest.spyOn(repoLogger, 'warn').mockImplementation(() => undefined);
    const realRepository = new BooksRepository(prismaMock as never, repoLogger);
    jest.spyOn(realRepository, 'saveBooks').mockResolvedValue([]);

    const ksdOffer = makeOffer(
      'KSD',
      'Захар Беркут',
      'Іван Франко',
      240,
      'zakhar-berkut',
    );
    const { booksService } = buildBooksService({
      booksRepository: realRepository,
      ksdSearch: jest.fn().mockResolvedValue([ksdOffer]),
    });

    const response = await booksService.searchAsUser('Захар Беркут');
    expect(response.results).toHaveLength(1);
    expect(response.results[0].id).toBe('4201');
  });

  it('does not let slow background offer upserts or analytics delay the cold search response while still returning a valid Book.id', async () => {
    const offer = makeOffer(
      'KSD',
      'Кайдашева сімʼя',
      'Іван Нечуй-Левицький',
      210,
      'kaidasheva',
    );

    const delay = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          resolve();
        }, ms);
        activeTimers.add(timer);
      });

    const booksRepoMock = {
      getOrCreateQueryId: jest.fn().mockResolvedValue(1),
      findBookIdsByLinks: jest
        .fn()
        .mockResolvedValue(new Map<string, number>()),
      ensureBookIds: jest.fn(async () => {
        await delay(15);
        return new Map<string, number>([[offer.link, 5501]]);
      }),
      saveBooks: jest.fn(async () => {
        await delay(1500);
        return [];
      }),
    };

    const slowLogSearch = jest.fn(async () => {
      await delay(1500);
      return { id: 1 };
    });

    const { booksService } = buildBooksService({
      booksRepository: booksRepoMock,
      ksdSearch: jest.fn().mockResolvedValue([offer]),
      saveSearchLog: slowLogSearch,
    });

    const startedAt = Date.now();
    const response = await booksService.searchBook(
      BigInt(777888),
      'Кайдашева сімʼя',
    );
    const elapsedMs = Date.now() - startedAt;

    // Fast response (< 350ms) despite 1.5s background saveBooks + 1.5s analytics
    expect(elapsedMs).toBeLessThan(350);
    expect(response).toHaveLength(1);
    expect(Object.values(response[0])[0].id).toBe('5501');

    // Heavy background tasks were initiated asynchronously
    expect(booksRepoMock.ensureBookIds).toHaveBeenCalledTimes(1);
    expect(booksRepoMock.saveBooks).toHaveBeenCalledTimes(1);
    expect(slowLogSearch).toHaveBeenCalledTimes(1);
  });

  it('never caches id: null in Redis when DB persistence fails, logs a warning, and still returns search results', async () => {
    const offer = makeOffer(
      'KSD',
      'Лісова пісня',
      'Леся Українка',
      250,
      'lisova-pisnia',
    );

    const booksRepoMock = {
      getOrCreateQueryId: jest.fn().mockResolvedValue(1),
      findBookIdsByLinks: jest
        .fn()
        .mockResolvedValue(new Map<string, number>()),
      ensureBookIds: jest
        .fn()
        .mockRejectedValue(new Error('PostgreSQL connection refused')),
      saveBooks: jest.fn().mockResolvedValue([]),
    };

    const { booksService, redisMock, warnSpy } = buildBooksService({
      booksRepository: booksRepoMock,
      ksdSearch: jest.fn().mockResolvedValue([offer]),
    });

    const response = await booksService.searchBook(
      BigInt(123456),
      'Лісова пісня',
      { skipAnalytics: true },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    // User still receives search results gracefully (no 500 error)
    expect(response).toHaveLength(1);
    const card = Object.values(response[0])[0];
    expect(card.id).toBeNull();

    // Redis must NEVER be populated with an incomplete id: null payload
    expect(redisMock.set).not.toHaveBeenCalled();

    // Warning logged cleanly
    const warnMessages = warnSpy.mock.calls.map((args: unknown[]) =>
      String(args[0]),
    );
    expect(
      warnMessages.some((msg) => msg.includes('Skipping Redis cache write')),
    ).toBe(true);
  });

  it('caches Store and Format IDs across ensureBookIds calls and batches multi-card Book creation', async () => {
    const prismaMock = createInMemoryPrismaMock();
    const repoLogger = new Logger('BooksRepoCacheSpec');
    const repo = new BooksRepository(prismaMock as never, repoLogger);

    const batch1 = [
      makeOffer('KSD', 'Книга 1', 'Автор 1', 200, 'book-1'),
      makeOffer('BookYe', 'Книга 2', 'Автор 2', 250, 'book-2'),
    ];
    const ids1 = await repo.ensureBookIds(batch1);
    expect(ids1.get(batch1[0].link)).toBe(4201);
    expect(ids1.get(batch1[1].link)).toBe(4202);
    expect(prismaMock.book.createMany).toHaveBeenCalledTimes(1);
    const storeCallsAfterFirst = prismaMock.store.findMany.mock.calls.length;
    const formatCallsAfterFirst = prismaMock.format.findMany.mock.calls.length;

    // Second call with same stores/formats must hit in-memory caches (zero extra store/format DB queries)
    const batch2 = [makeOffer('KSD', 'Книга 3', 'Автор 3', 300, 'book-3')];
    const ids2 = await repo.ensureBookIds(batch2);
    expect(ids2.get(batch2[0].link)).toBe(4203);
    expect(prismaMock.store.findMany.mock.calls.length).toBe(
      storeCallsAfterFirst,
    );
    expect(prismaMock.format.findMany.mock.calls.length).toBe(
      formatCallsAfterFirst,
    );
  });
});

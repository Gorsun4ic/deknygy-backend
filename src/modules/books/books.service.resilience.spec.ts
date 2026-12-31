import { Logger } from '@nestjs/common';
import { BooksService } from './books.service';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { type IBookInfo } from '../common/interfaces/api/book.info';

function createEmptyStoreMock() {
  return { search: jest.fn().mockResolvedValue([]) };
}

describe('BooksService resilience (decoupled Yakaboo + cache-first + graceful degradation)', () => {
  let yakabooMock: {
    search: jest.Mock;
    searchByAuthor: jest.Mock;
    searchByIsbn: jest.Mock;
  };
  let ksdMock: { search: jest.Mock };
  let bookYeMock: { search: jest.Mock };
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
    findFallbackForStores: jest.Mock;
    findAnyCachedBooks: jest.Mock;
    indexBooks: jest.Mock;
  };
  let circuitBreaker: StoreCircuitBreakerService;
  let booksService: BooksService;

  beforeEach(() => {
    yakabooMock = {
      search: jest.fn().mockResolvedValue([]),
      searchByAuthor: jest.fn().mockResolvedValue([]),
      searchByIsbn: jest.fn().mockResolvedValue([]),
    };
    ksdMock = { search: jest.fn().mockResolvedValue([]) };
    bookYeMock = { search: jest.fn().mockResolvedValue([]) };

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
      findFallbackForStores: jest.fn().mockResolvedValue([]),
      findAnyCachedBooks: jest.fn().mockResolvedValue([]),
      indexBooks: jest.fn().mockResolvedValue(undefined),
    };
    circuitBreaker = new StoreCircuitBreakerService({
      failureThreshold: 3,
      cooldownMs: 60_000,
    });

    const logger = new Logger('BooksServiceTest');
    jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);

    booksService = new BooksService(
      yakabooMock as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      ksdMock as never,
      createEmptyStoreMock() as never,
      bookYeMock as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      createEmptyStoreMock() as never,
      logger,
      redisMock as never,
      booksRepoMock as never,
      searchLogMock as never,
      { logCache: jest.fn() } as never,
      circuitBreaker,
      catalogCacheMock as never,
    );
  });

  it('returns healthy store results + stale cached Yakaboo entry when Yakaboo returns HTTP 403', async () => {
    const err403 = Object.assign(new Error('Yakaboo IP banned (403)'), {
      response: { status: 403 },
    });
    yakabooMock.searchByAuthor.mockRejectedValue(err403);
    yakabooMock.search.mockRejectedValue(err403);

    const ksdBook: IBookInfo = {
      title: 'Кобзар',
      author: 'Тарас Шевченко',
      price: 320,
      link: 'https://ksd.ua/kobzar',
      store: 'KSD',
      available: true,
      format: 1,
    };
    ksdMock.search.mockResolvedValue([ksdBook]);

    const staleYakabooBook: IBookInfo = {
      title: 'Кобзар',
      author: 'Тарас Шевченко',
      price: 299,
      link: 'https://yakaboo.ua/kobzar',
      store: 'Yakaboo',
      available: true,
      format: 1,
      isCachedPrice: true,
      cachedAt: '2026-01-10T12:00:00.000Z',
    };
    catalogCacheMock.findFallbackForStores.mockResolvedValue([
      staleYakabooBook,
    ]);

    const result = await booksService.searchBook(BigInt(1001), 'Кобзар');

    expect(result.length).toBeGreaterThan(0);
    const allBooks = result.flatMap((group) =>
      Object.values(group).flatMap((entry) => [
        ...entry.books[1],
        ...entry.books[2],
        ...entry.books[3],
      ]),
    );
    expect(allBooks.some((b) => b.store === 'KSD')).toBe(true);
    const cachedYakaboo = allBooks.find((b) => b.store === 'Yakaboo');
    expect(cachedYakaboo).toBeDefined();
    expect(cachedYakaboo?.isCachedPrice).toBe(true);
    expect(cachedYakaboo?.cachedAt).toBe('2026-01-10T12:00:00.000Z');
    expect(searchLogMock.logSearch).toHaveBeenCalledTimes(1);
    expect(searchLogMock.logUnsuccessfulSearch).not.toHaveBeenCalled();
  });

  it('serves fresh catalog cache hits before calling live stores', async () => {
    const freshBook: IBookInfo = {
      title: 'Тигролови',
      author: 'Іван Багряний',
      price: 245,
      link: 'https://book-ye.com.ua/tyhrolovy',
      store: 'BookYe',
      available: true,
      format: 1,
    };
    catalogCacheMock.findFreshBooks.mockResolvedValue([freshBook]);

    const result = await booksService.searchBook(BigInt(1002), 'Тигролови');

    expect(result.length).toBeGreaterThan(0);
    expect(yakabooMock.search).not.toHaveBeenCalled();
    expect(yakabooMock.searchByAuthor).not.toHaveBeenCalled();
    expect(ksdMock.search).not.toHaveBeenCalled();
    expect(bookYeMock.search).not.toHaveBeenCalled();
  });

  it('skips Yakaboo once its circuit breaker trips OPEN after repeated 403s', async () => {
    const err403 = Object.assign(new Error('Forbidden'), {
      response: { status: 403 },
    });
    circuitBreaker.recordFailure('Yakaboo', err403);
    circuitBreaker.recordFailure('Yakaboo', err403);
    circuitBreaker.recordFailure('Yakaboo', err403);

    bookYeMock.search.mockResolvedValue([
      {
        title: 'Дюна',
        author: 'Френк Герберт',
        price: 490,
        link: 'https://book-ye.com.ua/dune',
        store: 'BookYe',
        available: true,
        format: 1,
      },
    ]);

    const result = await booksService.searchBook(BigInt(1003), 'Дюна');

    expect(result.length).toBeGreaterThan(0);
    expect(yakabooMock.search).not.toHaveBeenCalled();
    expect(yakabooMock.searchByAuthor).not.toHaveBeenCalled();
  });

  it('falls back to other stores for ISBN queries when Yakaboo ISBN lookup returns 403', async () => {
    yakabooMock.searchByIsbn.mockRejectedValue(
      Object.assign(new Error('Forbidden'), { response: { status: 403 } }),
    );
    ksdMock.search.mockResolvedValue([
      {
        title: '1984',
        author: 'Джордж Орвелл',
        price: 260,
        link: 'https://ksd.ua/1984',
        store: 'KSD',
        available: true,
        format: 1,
      },
    ]);

    const result = await booksService.searchBook(BigInt(1004), '9786171268715');

    expect(result.length).toBeGreaterThan(0);
    expect(searchLogMock.logSearch).toHaveBeenCalledTimes(1);
  });

  it('logs a FAILED search status when every single store fails and cache is empty', async () => {
    const err503 = Object.assign(new Error('Upstream unavailable'), {
      response: { status: 503 },
    });
    for (const apiCall of booksService.getApiCalls()) {
      jest.spyOn(apiCall.service, 'search').mockRejectedValue(err503);
    }
    yakabooMock.searchByAuthor.mockRejectedValue(err503);

    const result = await booksService.searchBook(
      BigInt(1005),
      'Неіснуюча Книга Тест',
    );

    expect(result).toEqual([]);
    expect(searchLogMock.logUnsuccessfulSearch).toHaveBeenCalledWith(
      BigInt(1005),
      expect.any(String),
      expect.objectContaining({ failed: true }),
    );
  });

  it('attaches canonical database book IDs to both groups and individual offers on searchBook', async () => {
    ksdMock.search.mockResolvedValue([
      {
        title: 'Кобзар',
        author: 'Тарас Шевченко',
        price: 320,
        link: 'https://ksd.ua/kobzar',
        store: 'KSD',
        available: true,
        format: 1,
      },
    ]);
    bookYeMock.search.mockResolvedValue([
      {
        title: 'Кобзар',
        author: 'Тарас Шевченко',
        price: 99,
        link: 'https://book-ye.com.ua/kobzar-ebook',
        store: 'BookYe',
        available: true,
        format: 2,
      },
    ]);
    booksRepoMock.findBookIdsByLinks.mockResolvedValue(
      new Map<string, number>([
        ['https://ksd.ua/kobzar', 101],
        ['https://book-ye.com.ua/kobzar-ebook', 202],
      ]),
    );

    const result = await booksService.searchBook(BigInt(1006), 'Кобзар');

    expect(result).toHaveLength(1);
    const group = Object.values(result[0])[0];
    expect(group.id).toBe('101');
    expect(group.books[1][0].id).toBe('101');
    expect(group.books[2][0].id).toBe('202');
    expect(booksRepoMock.findBookIdsByLinks).toHaveBeenCalledWith(
      expect.arrayContaining([
        'https://ksd.ua/kobzar',
        'https://book-ye.com.ua/kobzar-ebook',
      ]),
    );
  });
});

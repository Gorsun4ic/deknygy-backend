import { BadRequestException, Logger } from '@nestjs/common';
import { type ConfigService } from '@nestjs/config';
import { BooksService } from '../books/books.service';
import { AuthorCatalogService } from '../books/catalog/author-catalog.service';
import { CatalogCacheService } from '../books/catalog/catalog-cache.service';
import { SearchSynonymsService } from '../books/catalog/search-synonyms.service';
import { StoreCircuitBreakerService } from '../books/resilience/circuit-breaker.service';
import { type IBookInfo } from '../common/interfaces/api/book.info';
import { AdminController } from './admin.controller';
import { AdminAuthGuard } from './guards/admin-auth.guard';
import { AdminCatalogService } from './services/admin-catalog.service';

function makeConfig(overrides: Record<string, string | undefined> = {}) {
  return {
    get: jest.fn((key: string) => overrides[key]),
  } as unknown as ConfigService;
}

function makeBooksServiceWithMocks(overrides?: {
  vivatBooks?: IBookInfo[];
  vivatSearch?: jest.Mock;
  yakabooBooks?: IBookInfo[];
  redisGet?: jest.Mock;
  synonyms?: Array<{ id: number; sourceTerm: string; targetTerm: string }>;
  bookIdByLink?: Map<string, number>;
}) {
  const emptyStore = () => ({ search: jest.fn().mockResolvedValue([]) });
  const vivatSearch =
    overrides?.vivatSearch ??
    jest.fn().mockResolvedValue(overrides?.vivatBooks ?? []);
  const yakabooService = {
    search: jest.fn().mockResolvedValue(overrides?.yakabooBooks ?? []),
    searchByAuthor: jest.fn().mockResolvedValue([]),
    searchByIsbn: jest.fn().mockResolvedValue([]),
  };

  const redisService = {
    get: overrides?.redisGet ?? jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    checkRateLimit: jest.fn().mockResolvedValue(true),
    getRemainingRequests: jest.fn().mockResolvedValue(20),
  };

  const booksRepository = {
    getOrCreateQueryId: jest.fn().mockResolvedValue(999),
    saveBooks: jest.fn().mockResolvedValue([]),
    findBookIdsByLinks: jest
      .fn()
      .mockResolvedValue(overrides?.bookIdByLink ?? new Map<string, number>()),
  };

  const searchLogService = {
    logSearch: jest.fn().mockResolvedValue(undefined),
    logUnsuccessfulSearch: jest.fn().mockResolvedValue(undefined),
  };

  const cacheLogService = {
    logCacheHit: jest.fn().mockResolvedValue(undefined),
  };

  const prismaMock = {
    book: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    authorAlias: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    searchSynonym: {
      findMany: jest.fn().mockResolvedValue(
        (overrides?.synonyms ?? []).map((s) => ({
          ...s,
          createdAt: new Date('2026-12-30T00:00:00.000Z'),
        })),
      ),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };

  const circuitBreaker = new StoreCircuitBreakerService();
  const catalogCache = new CatalogCacheService(
    prismaMock as never,
    redisService as never,
  );
  const authorCatalog = new AuthorCatalogService(prismaMock as never);
  const synonymsService = new SearchSynonymsService(
    prismaMock as never,
    redisService as never,
  );

  const booksService = new BooksService(
    yakabooService as never,
    emptyStore() as never,
    emptyStore() as never,
    { search: vivatSearch } as never,
    emptyStore() as never,
    emptyStore() as never,
    emptyStore() as never,
    emptyStore() as never,
    emptyStore() as never,
    emptyStore() as never,
    emptyStore() as never,
    emptyStore() as never,
    emptyStore() as never,
    new Logger('BooksServiceTest'),
    redisService as never,
    booksRepository as never,
    searchLogService as never,
    cacheLogService as never,
    circuitBreaker,
    catalogCache,
    authorCatalog,
    synonymsService,
  );

  return {
    booksService,
    searchLogService,
    booksRepository,
    redisService,
    vivatSearch,
  };
}

describe('Admin Authors Directory & Search-as-User (Zero Analytics)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Authors Directory & Search (GET /api/admin/authors)', () => {
    it('returns paginated authors with default books_count sort, aliases, books_count, and created_at', async () => {
      const createdAt1 = new Date('2026-11-10T09:00:00.000Z');
      const createdAt2 = new Date('2026-12-01T12:30:00.000Z');

      const queryRaw = jest
        .fn()
        .mockResolvedValueOnce([{ total: BigInt(412) }])
        .mockResolvedValueOnce([{ id: 7 }, { id: 3 }]);

      const prismaMock = {
        $queryRaw: queryRaw,
        author: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 3,
              canonicalName: 'Тарас Шевченко',
              createdAt: createdAt2,
              aliases: [{ id: 20, alias: 'Шевченко' }],
              _count: { bookAuthors: 5 },
            },
            {
              id: 7,
              canonicalName: 'Михайло Коцюбинський',
              createdAt: createdAt1,
              aliases: [
                { id: 10, alias: 'Коцюбинський' },
                { id: 11, alias: 'М. Коцюбинський' },
              ],
              _count: { bookAuthors: 8 },
            },
          ]),
        },
      };

      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig(),
      );
      const params = service.parseAuthorDirectoryQuery({});
      const res = await service.listAuthorsDirectory(params);

      expect(params).toEqual({
        q: '',
        page: 1,
        limit: 30,
        sort: 'books_count',
      });

      const idSql = (
        queryRaw.mock.calls[1] as [{ strings: string[]; values: unknown[] }]
      )[0];
      expect(idSql.strings.join(' ')).toContain(
        'ORDER BY COUNT(ba."bookId") DESC',
      );

      // Preserves exact SQL sort order (id 7 before id 3)
      expect(res).toEqual({
        page: 1,
        limit: 30,
        total: 412,
        items: [
          {
            id: '7',
            name: 'Михайло Коцюбинський',
            aliases: ['Коцюбинський', 'М. Коцюбинський'],
            books_count: 8,
            created_at: createdAt1.toISOString(),
          },
          {
            id: '3',
            name: 'Тарас Шевченко',
            aliases: ['Шевченко'],
            books_count: 5,
            created_at: createdAt2.toISOString(),
          },
        ],
      });
    });

    it('supports sort=name, sort=created_at, search filtering with wildcard escaping, and pg_trgm fallback', async () => {
      const trgmErr = new Error('function similarity does not exist');
      const queryRaw = jest
        .fn()
        // Call 1: sort=name with q -> trgm fails on parallel pair, falls back to ILIKE
        .mockRejectedValueOnce(trgmErr)
        .mockRejectedValueOnce(trgmErr)
        .mockResolvedValueOnce([{ total: BigInt(0) }])
        .mockResolvedValueOnce([])
        // Call 2: sort=created_at with empty q
        .mockResolvedValueOnce([{ total: BigInt(0) }])
        .mockResolvedValueOnce([]);

      const prismaMock = {
        $queryRaw: queryRaw,
        author: { findMany: jest.fn().mockResolvedValue([]) },
      };

      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig(),
      );

      await service.listAuthorsDirectory(
        service.parseAuthorDirectoryQuery({
          q: 'Коцюб%_test',
          sort: 'name',
          page: '2',
          limit: '15',
        }),
      );

      const nameOrderSql = (
        queryRaw.mock.calls[3] as [{ strings: string[]; values: unknown[] }]
      )[0];
      expect(nameOrderSql.strings.join(' ')).toContain(
        'ORDER BY LOWER(a."canonicalName") ASC',
      );
      expect(nameOrderSql.strings.join(' ')).not.toContain('similarity(');
      expect(nameOrderSql.values).toContain('%Коцюб\\%\\_test%');
      expect(nameOrderSql.values).toContain(15); // limit
      expect(nameOrderSql.values).toContain(15); // offset = (2-1)*15

      await service.listAuthorsDirectory(
        service.parseAuthorDirectoryQuery({ sort: 'created_at' }),
      );

      const createdOrderSql = (
        queryRaw.mock.calls[5] as [{ strings: string[]; values: unknown[] }]
      )[0];
      expect(createdOrderSql.strings.join(' ')).toContain(
        'ORDER BY a."createdAt" DESC',
      );
    });

    it('rejects invalid sort, pagination, and overly long queries', () => {
      const service = new AdminCatalogService({} as never, makeConfig());
      expect(() =>
        service.parseAuthorDirectoryQuery({ sort: 'random_sql' }),
      ).toThrow(BadRequestException);
      expect(() => service.parseAuthorDirectoryQuery({ page: '0' })).toThrow(
        BadRequestException,
      );
      expect(() => service.parseAuthorDirectoryQuery({ limit: '101' })).toThrow(
        BadRequestException,
      );
      expect(() =>
        service.parseAuthorDirectoryQuery({ q: 'x'.repeat(201) }),
      ).toThrow(BadRequestException);
    });
  });

  describe('2. Search as User — Full Results, Zero DB Analytics Logging (POST /api/admin/search/as-user)', () => {
    it('executes full production search pipeline (normalization, synonyms, live stores, ranking) with ZERO analytics writes', async () => {
      const vivatLink = 'https://vivat.com.ua/product/derzhavets/';
      const yakabooLink = 'https://yakaboo.ua/product/derzhavets/';

      const {
        booksService,
        searchLogService,
        booksRepository,
        redisService,
        vivatSearch,
      } = makeBooksServiceWithMocks({
        synonyms: [{ id: 1, sourceTerm: 'князь', targetTerm: 'державець' }],
        vivatBooks: [
          {
            title: 'Державець',
            author: 'Нікколо Макіавеллі',
            price: 320,
            link: vivatLink,
            store: 'Vivat',
            available: true,
            format: 1,
            isbn: '9786176791454',
          },
        ],
        yakabooBooks: [
          {
            title: 'Державець',
            author: 'Нікколо Макіавеллі',
            price: 295,
            link: yakabooLink,
            store: 'Yakaboo',
            available: true,
            format: 1,
            isbn: '9786176791454',
          },
        ],
        bookIdByLink: new Map([[vivatLink, 42]]),
      });

      const res = await booksService.searchAsUser('1️⃣ князь купити');

      // Normalized & synonym-rewritten query executed against real store adapters
      expect(vivatSearch).toHaveBeenCalledWith('державець');
      expect(res.query).toBe('1️⃣ князь купити');
      expect(res.normalized_query).toBe('державець');
      expect(res.total_results).toBe(1);
      expect(typeof res.latency_ms).toBe('number');
      expect(res.results[0]).toEqual({
        id: '42',
        title: 'Державець',
        author: 'Нікколо Макіавеллі',
        isbn: '9786176791454',
        min_price: 295,
        offers: [
          {
            store_name: 'Yakaboo',
            price: 295,
            currency: 'UAH',
            in_stock: true,
            url: yakabooLink,
          },
          {
            store_name: 'Vivat',
            price: 320,
            currency: 'UAH',
            in_stock: true,
            url: vivatLink,
          },
        ],
      });

      // CRITICAL: Zero analytics / search-log / query-counter / rate-limit writes!
      expect(searchLogService.logSearch).not.toHaveBeenCalled();
      expect(searchLogService.logUnsuccessfulSearch).not.toHaveBeenCalled();
      expect(booksRepository.getOrCreateQueryId).not.toHaveBeenCalled();
      expect(redisService.checkRateLimit).not.toHaveBeenCalled();
    });

    it('preserves skipAnalytics across keyboard-layout fallback retries and zero-result searches', async () => {
      const vivatSearch = jest
        .fn()
        // First pass ("lth;fdtwm") returns 0 results
        .mockResolvedValueOnce([])
        // Layout fallback retry ("державець") returns 0 results too -> unsuccessful path
        .mockResolvedValueOnce([]);

      const { booksService, searchLogService, booksRepository } =
        makeBooksServiceWithMocks({ vivatSearch });

      const res = await booksService.searchAsUser('lth;fdtwm');

      expect(res.query).toBe('lth;fdtwm');
      expect(res.normalized_query).toBe('державець');
      expect(res.total_results).toBe(0);
      expect(res.results).toEqual([]);

      // Must NOT log failed/zero-result query into analytics or UnsuccessfulSearch
      expect(searchLogService.logSearch).not.toHaveBeenCalled();
      expect(searchLogService.logUnsuccessfulSearch).not.toHaveBeenCalled();
      expect(booksRepository.getOrCreateQueryId).not.toHaveBeenCalled();
    });

    it('returns Redis-cached grouped results with ZERO analytics or DB writes on cache hit', async () => {
      const cachedGrouped = [
        {
          Кобзар: {
            similarity: 1,
            books: {
              1: [
                {
                  title: 'Кобзар',
                  author: 'Тарас Шевченко',
                  price: 240,
                  link: 'https://vivat.com.ua/kobzar',
                  store: 'Vivat',
                  available: true,
                  format: 1,
                  isbn: '9786176799999',
                },
              ],
              2: [],
              3: [],
            },
          },
        },
      ];

      const { booksService, searchLogService, booksRepository } =
        makeBooksServiceWithMocks({
          redisGet: jest.fn().mockResolvedValue(JSON.stringify(cachedGrouped)),
          bookIdByLink: new Map([['https://vivat.com.ua/kobzar', 88]]),
        });

      const res = await booksService.searchAsUser('Кобзар');

      expect(res.total_results).toBe(1);
      expect(res.results[0]).toEqual({
        id: '88',
        title: 'Кобзар',
        author: 'Тарас Шевченко',
        isbn: '9786176799999',
        min_price: 240,
        offers: [
          {
            store_name: 'Vivat',
            price: 240,
            currency: 'UAH',
            in_stock: true,
            url: 'https://vivat.com.ua/kobzar',
          },
        ],
      });

      expect(searchLogService.logSearch).not.toHaveBeenCalled();
      expect(searchLogService.logUnsuccessfulSearch).not.toHaveBeenCalled();
      expect(booksRepository.getOrCreateQueryId).not.toHaveBeenCalled();
      expect(booksRepository.saveBooks).not.toHaveBeenCalled();
    });

    it('validates searchAsUser input strictly', async () => {
      const { booksService } = makeBooksServiceWithMocks();
      await expect(booksService.searchAsUser('')).rejects.toThrow(
        BadRequestException,
      );
      await expect(booksService.searchAsUser('   ')).rejects.toThrow(
        BadRequestException,
      );
      await expect(booksService.searchAsUser(123)).rejects.toThrow(
        BadRequestException,
      );
      await expect(booksService.searchAsUser('a'.repeat(257))).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('3. AdminController wiring & AdminAuthGuard protection', () => {
    it('routes GET /api/admin/authors, GET /api/admin/authors/:id, and POST /api/admin/search/as-user cleanly', async () => {
      const booksMock = {
        searchAsUser: jest.fn().mockResolvedValue({
          query: 'Кобзар',
          normalized_query: 'кобзар',
          total_results: 0,
          latency_ms: 12,
          results: [],
        }),
      };

      const catalogMock = {
        parseAuthorDirectoryQuery: jest.fn().mockReturnValue({
          q: 'шевч',
          page: 1,
          limit: 30,
          sort: 'books_count',
        }),
        listAuthorsDirectory: jest.fn().mockResolvedValue({
          page: 1,
          limit: 30,
          total: 1,
          items: [],
        }),
        parseAuthorDetailQuery: jest.fn().mockReturnValue({
          page: 1,
          limit: 50,
        }),
        getAuthorDetail: jest.fn().mockResolvedValue({
          id: '7',
          name: 'Тарас Шевченко',
          aliases: [],
          books_count: 3,
          books: { page: 1, limit: 50, total: 3, items: [] },
        }),
      };

      const controller = new AdminController(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        booksMock as never,
        undefined,
        catalogMock as never,
      );

      await controller.listAuthorsDirectory('шевч', '1', '30', 'books_count');
      await controller.getAuthorById('7', '1', '50');
      await controller.searchAsUser({ query: 'Кобзар' });

      expect(catalogMock.listAuthorsDirectory).toHaveBeenCalledWith({
        q: 'шевч',
        page: 1,
        limit: 30,
        sort: 'books_count',
      });
      expect(catalogMock.getAuthorDetail).toHaveBeenCalledWith('7', {
        page: 1,
        limit: 50,
      });
      expect(booksMock.searchAsUser).toHaveBeenCalledWith('Кобзар');

      const guard = new AdminAuthGuard(
        makeConfig({ ADMIN_SECRET: 'secret-value' }),
      );
      const unauthorizedCtx = {
        switchToHttp: () => ({
          getRequest: () => ({ headers: {} }),
        }),
      };
      expect(() => guard.canActivate(unauthorizedCtx as never)).toThrow();
    });
  });
});

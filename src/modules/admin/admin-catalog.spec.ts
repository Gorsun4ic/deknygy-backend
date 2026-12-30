import { BadRequestException, NotFoundException } from '@nestjs/common';
import { type ConfigService } from '@nestjs/config';
import { AuthorCatalogService } from '../books/catalog/author-catalog.service';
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

describe('Catalog Explorer API (/api/admin/catalog/*)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Unified Catalog Search & Data-Quality Filters', () => {
    it('supports browse mode (empty q), multi-store offer aggregation, and type filtering', async () => {
      const updatedOld = new Date('2026-12-28T10:00:00.000Z');
      const updatedNew = new Date('2026-12-30T08:00:00.000Z');

      const queryRaw = jest
        .fn()
        .mockResolvedValueOnce([{ total: BigInt(2) }]) // books count
        .mockResolvedValueOnce([{ id: 10 }]) // books ids
        .mockResolvedValueOnce([{ total: BigInt(1) }]) // authors count
        .mockResolvedValueOnce([{ id: 5 }]); // authors ids

      const bookRowPrimary = {
        id: 10,
        title: 'Державець',
        normalizedTitle: 'державець',
        author: 'Нікколо Макіавеллі',
        phoneticAuthor: 'nikkolo makiavelli',
        isbn: '9786176791454',
        link: 'https://vivat.com.ua/product/derzhavets/',
        available: true,
        updatedAt: updatedOld,
        store: { title: 'Vivat' },
        prices: [{ price: 320, recordedAt: updatedOld }],
        bookAuthors: [
          {
            authorId: 5,
            author: { id: 5, canonicalName: 'Нікколо Макіавеллі' },
          },
        ],
      };

      const bookRowSibling = {
        id: 11,
        title: 'Державець',
        normalizedTitle: 'державець',
        author: 'Нікколо Макіавеллі',
        phoneticAuthor: 'nikkolo makiavelli',
        isbn: '9786176791454',
        link: 'https://yakaboo.ua/derzhavets',
        available: true,
        updatedAt: updatedNew,
        store: { title: 'Yakaboo' },
        prices: [{ price: 290, recordedAt: updatedNew }],
        bookAuthors: [],
      };

      const prismaMock = {
        $queryRaw: queryRaw,
        book: {
          findMany: jest
            .fn()
            .mockResolvedValueOnce([bookRowPrimary])
            .mockResolvedValueOnce([bookRowPrimary, bookRowSibling]),
        },
        author: {
          findMany: jest.fn().mockResolvedValueOnce([
            {
              id: 5,
              canonicalName: 'Нікколо Макіавеллі',
              aliases: [
                { id: 1, alias: 'Нікколо Макіавеллі' },
                { id: 2, alias: 'Макіавеллі' },
              ],
              _count: { bookAuthors: 4 },
            },
          ]),
        },
      };

      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig(),
      );
      const params = service.parseSearchQuery({ page: '1', limit: '30' });
      const res = await service.searchCatalog(
        params,
        new Date('2026-12-30T12:00:00.000Z'),
      );

      expect(res).toEqual({
        page: 1,
        limit: 30,
        books: {
          total: 2,
          items: [
            {
              id: '10',
              title: 'Державець',
              isbn: '9786176791454',
              authors: [{ id: '5', name: 'Нікколо Макіавеллі' }],
              min_price: 290,
              offers_count: 2,
              updated_at: updatedNew.toISOString(),
            },
          ],
        },
        authors: {
          total: 1,
          items: [
            {
              id: '5',
              name: 'Нікколо Макіавеллі',
              aliases: ['Нікколо Макіавеллі', 'Макіавеллі'],
              books_count: 4,
            },
          ],
        },
      });
    });

    it('applies missing_isbn, stale, and configurable price_outlier SQL filters and respects type=books|authors', async () => {
      const queryRaw = jest.fn().mockResolvedValue([{ total: BigInt(0) }]);
      const prismaMock = {
        $queryRaw: queryRaw,
        book: { findMany: jest.fn().mockResolvedValue([]) },
        author: { findMany: jest.fn().mockResolvedValue([]) },
      };

      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig({ CATALOG_PRICE_OUTLIER_MAX: '7500' }),
      );
      const now = new Date('2026-12-30T12:00:00.000Z');

      // 1. price_outlier with type=books skips authors query completely
      const outlierRes = await service.searchCatalog(
        service.parseSearchQuery({
          type: 'books',
          filter: 'price_outlier',
        }),
        now,
      );
      expect(outlierRes.authors).toEqual({ total: 0, items: [] });
      expect(queryRaw).toHaveBeenCalledTimes(2);
      const outlierSql = (
        queryRaw.mock.calls[0] as [{ strings: string[]; values: unknown[] }]
      )[0];
      expect(outlierSql.strings.join(' ')).toContain('lp."price" <= 0');
      expect(outlierSql.values).toContain(7500);

      queryRaw.mockClear();

      // 2. stale filter binds 24h cutoff date
      await service.searchCatalog(
        service.parseSearchQuery({
          type: 'books',
          filter: 'stale',
        }),
        now,
      );
      const staleSql = (
        queryRaw.mock.calls[0] as [{ strings: string[]; values: unknown[] }]
      )[0];
      expect(staleSql.strings.join(' ')).toContain(
        'COALESCE(lp."recordedAt", b."updatedAt") <',
      );
      expect(staleSql.values).toContainEqual(
        new Date('2026-12-29T12:00:00.000Z'),
      );

      queryRaw.mockClear();

      // 3. missing_isbn filter
      await service.searchCatalog(
        service.parseSearchQuery({
          type: 'books',
          filter: 'missing_isbn',
        }),
        now,
      );
      const missingIsbnSql = (
        queryRaw.mock.calls[0] as [{ strings: string[]; values: unknown[] }]
      )[0];
      expect(missingIsbnSql.strings.join(' ')).toContain('b."isbn" IS NULL');

      queryRaw.mockClear();

      // 4. type=authors skips book queries
      const authorsOnly = await service.searchCatalog(
        service.parseSearchQuery({ type: 'authors', q: 'коцюб' }),
        now,
      );
      expect(authorsOnly.books).toEqual({ total: 0, items: [] });
      expect(queryRaw).toHaveBeenCalledTimes(2);
    });

    it('escapes ILIKE wildcards, binds ISBN prefix, and gracefully falls back when pg_trgm is unavailable', async () => {
      const trgmErr = new Error(
        'function similarity(text, unknown) does not exist',
      );
      const queryRaw = jest
        .fn()
        .mockRejectedValueOnce(trgmErr) // trgm count
        .mockRejectedValueOnce(trgmErr) // trgm ids
        .mockResolvedValueOnce([{ total: BigInt(0) }]) // fallback count
        .mockResolvedValueOnce([]); // fallback ids

      const prismaMock = {
        $queryRaw: queryRaw,
        book: { findMany: jest.fn().mockResolvedValue([]) },
        author: { findMany: jest.fn().mockResolvedValue([]) },
      };

      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig(),
      );

      const res = await service.searchCatalog(
        service.parseSearchQuery({
          q: '978-617%_test',
          type: 'books',
        }),
      );

      expect(res.books).toEqual({ total: 0, items: [] });
      // 2 parallel trgm calls failed -> 2 parallel ILIKE-only fallback calls succeeded
      expect(queryRaw).toHaveBeenCalledTimes(4);
      const fallbackSql = (
        queryRaw.mock.calls[2] as [{ strings: string[]; values: unknown[] }]
      )[0];
      expect(fallbackSql.strings.join(' ')).not.toContain('similarity(');
      expect(fallbackSql.values).toContain('%978-617\\%\\_test%');
    });

    it('validates search query parameters strictly', () => {
      const service = new AdminCatalogService({} as never, makeConfig());
      expect(() => service.parseSearchQuery({ type: 'invalid' })).toThrow(
        BadRequestException,
      );
      expect(() => service.parseSearchQuery({ filter: 'broken' })).toThrow(
        BadRequestException,
      );
      expect(() => service.parseSearchQuery({ page: '0' })).toThrow(
        BadRequestException,
      );
      expect(() => service.parseSearchQuery({ limit: '500' })).toThrow(
        BadRequestException,
      );
      expect(() => service.parseSearchQuery({ q: 'a'.repeat(201) })).toThrow(
        BadRequestException,
      );
    });
  });

  describe('2. Book Detail View (GET /api/admin/catalog/books/:id)', () => {
    it('returns full book metadata, clickable authors, and sorted offers across bookstores', async () => {
      const t1 = new Date('2026-12-29T10:00:00.000Z');
      const t2 = new Date('2026-12-30T09:00:00.000Z');
      const t3 = new Date('2026-12-30T07:00:00.000Z');

      const bookPrimary = {
        id: 42,
        title: 'Intermezzo',
        normalizedTitle: 'intermezzo',
        author: 'Михайло Коцюбинський',
        phoneticAuthor: 'mihajlo kociubinskij',
        isbn: '9786176790001',
        link: 'https://vivat.com.ua/intermezzo',
        available: true,
        updatedAt: t1,
        store: { title: 'Vivat' },
        prices: [{ price: 280, recordedAt: t1 }],
        bookAuthors: [
          {
            authorId: 7,
            author: { id: 7, canonicalName: 'Михайло Коцюбинський' },
          },
        ],
      };

      const siblingCheaper = {
        ...bookPrimary,
        id: 43,
        link: 'https://ksd.ua/intermezzo',
        available: true,
        updatedAt: t2,
        store: { title: 'KSD' },
        prices: [{ price: 240, recordedAt: t2 }],
        bookAuthors: [],
      };

      const siblingOutOfStock = {
        ...bookPrimary,
        id: 44,
        link: 'https://yakaboo.ua/intermezzo',
        available: false,
        updatedAt: t3,
        store: { title: 'Yakaboo' },
        prices: [{ price: 210, recordedAt: t3 }],
        bookAuthors: [],
      };

      const prismaMock = {
        book: {
          findUnique: jest.fn().mockResolvedValue(bookPrimary),
          findMany: jest
            .fn()
            .mockResolvedValue([
              bookPrimary,
              siblingCheaper,
              siblingOutOfStock,
            ]),
        },
      };

      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig(),
      );
      const detail = await service.getBookDetail('42');

      expect(detail).toEqual({
        id: '42',
        title: 'Intermezzo',
        isbn: '9786176790001',
        authors: [{ id: '7', name: 'Михайло Коцюбинський' }],
        updated_at: t2.toISOString(),
        offers: [
          {
            store_name: 'KSD',
            price: 240,
            currency: 'UAH',
            in_stock: true,
            url: 'https://ksd.ua/intermezzo',
            updated_at: t2.toISOString(),
          },
          {
            store_name: 'Vivat',
            price: 280,
            currency: 'UAH',
            in_stock: true,
            url: 'https://vivat.com.ua/intermezzo',
            updated_at: t1.toISOString(),
          },
          {
            store_name: 'Yakaboo',
            price: 210,
            currency: 'UAH',
            in_stock: false,
            url: 'https://yakaboo.ua/intermezzo',
            updated_at: t3.toISOString(),
          },
        ],
      });
    });

    it('rejects invalid book IDs and throws 404 for unknown book', async () => {
      const prismaMock = {
        book: {
          findUnique: jest.fn().mockResolvedValue(null),
        },
      };
      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig(),
      );

      await expect(service.getBookDetail('abc')).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.getBookDetail('999')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('3. 1-Click Single-Book Refresh (POST /api/admin/catalog/books/:id/refresh)', () => {
    it('prefers ISBN, falls back to title when store does not index ISBN, persists offers, and returns refresh_summary', async () => {
      const beforeDate = new Date('2026-12-28T10:00:00.000Z');
      const afterDate = new Date('2026-12-30T11:00:00.000Z');

      const existingBook = {
        id: 10,
        title: 'Державець',
        normalizedTitle: 'державець',
        author: 'Нікколо Макіавеллі',
        phoneticAuthor: 'nikkolo makiavelli',
        isbn: '9786176791454',
        link: 'https://vivat.com.ua/product/derzhavets/',
        available: true,
        queryId: 3,
        updatedAt: beforeDate,
        store: { title: 'Vivat' },
        prices: [{ price: 320, recordedAt: beforeDate }],
        bookAuthors: [
          {
            authorId: 5,
            author: { id: 5, canonicalName: 'Нікколо Макіавеллі' },
          },
        ],
      };

      const refreshedBook = {
        ...existingBook,
        updatedAt: afterDate,
        prices: [{ price: 299, recordedAt: afterDate }],
      };

      const prismaMock = {
        book: {
          findUnique: jest
            .fn()
            .mockResolvedValueOnce(existingBook)
            .mockResolvedValueOnce(refreshedBook),
          findMany: jest.fn().mockResolvedValue([refreshedBook]),
        },
      };

      const yakabooSearchByIsbn = jest.fn().mockResolvedValue([
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 315,
          link: 'https://yakaboo.ua/derzhavets',
          store: 'Yakaboo',
          available: true,
          format: 1,
          isbn: '9786176791454',
        } satisfies IBookInfo,
      ]);

      const vivatSearch = jest
        .fn()
        // First call with ISBN returns empty
        .mockResolvedValueOnce([])
        // Fallback call with title returns matching book
        .mockResolvedValueOnce([
          {
            title: 'Державець',
            author: 'Нікколо Макіавеллі',
            price: 299,
            link: 'https://vivat.com.ua/product/derzhavets/',
            store: 'Vivat',
            available: true,
            format: 1,
          } satisfies IBookInfo,
        ]);

      const ksdSearch = jest.fn().mockResolvedValue([]);
      const downStoreSearch = jest
        .fn()
        .mockRejectedValue(new Error('HTTP 503 Service Unavailable'));

      const booksServiceMock = {
        getApiCalls: jest.fn().mockReturnValue([
          {
            name: 'Yakaboo',
            service: {
              search: jest.fn(),
              searchByIsbn: yakabooSearchByIsbn,
            },
          },
          { name: 'Vivat', service: { search: vivatSearch } },
          { name: 'KSD', service: { search: ksdSearch } },
          { name: 'ReadEat', service: { search: downStoreSearch } },
        ]),
      };

      const booksRepositoryMock = {
        saveBooks: jest.fn().mockResolvedValue([]),
      };

      const catalogCacheMock = {
        indexBooks: jest.fn().mockResolvedValue(undefined),
      };

      const circuitBreaker = new StoreCircuitBreakerService();

      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig(),
        booksServiceMock as never,
        booksRepositoryMock as never,
        catalogCacheMock as never,
        circuitBreaker,
      );

      const res = await service.refreshBook('10');

      expect(yakabooSearchByIsbn).toHaveBeenCalledWith('9786176791454');
      expect(vivatSearch).toHaveBeenNthCalledWith(1, '9786176791454');
      expect(vivatSearch).toHaveBeenNthCalledWith(2, 'Державець');

      expect(booksRepositoryMock.saveBooks).toHaveBeenCalledTimes(1);
      const savedPayload = (
        booksRepositoryMock.saveBooks.mock.calls[0] as [IBookInfo[], number]
      )[0];
      expect(savedPayload).toHaveLength(2);
      expect(savedPayload.map((b) => b.store).sort()).toEqual([
        'Vivat',
        'Yakaboo',
      ]);
      // Preserves book's ISBN on stores that didn't return ISBN
      expect(savedPayload.every((b) => b.isbn === '9786176791454')).toBe(true);

      expect(catalogCacheMock.indexBooks).toHaveBeenCalledWith(
        savedPayload,
        'Державець',
        '9786176791454',
      );

      expect(res.id).toBe('10');
      expect(res.offers[0].price).toBe(299);
      expect(res.refresh_summary).toEqual([
        { store_name: 'Yakaboo', status: 'updated', error: null },
        { store_name: 'Vivat', status: 'updated', error: null },
        { store_name: 'KSD', status: 'not_found', error: null },
        {
          store_name: 'ReadEat',
          status: 'error',
          error: 'HTTP 503 Service Unavailable',
        },
      ]);
    });

    it('uses title + author query when book has no ISBN', async () => {
      const now = new Date('2026-12-30T11:00:00.000Z');
      const bookNoIsbn = {
        id: 20,
        title: 'Кобзар',
        normalizedTitle: 'кобзар',
        author: 'Тарас Шевченко',
        phoneticAuthor: 'taras sevchenko',
        isbn: null,
        link: 'https://vivat.com.ua/kobzar',
        available: true,
        queryId: null,
        updatedAt: now,
        store: { title: 'Vivat' },
        prices: [{ price: 250, recordedAt: now }],
        bookAuthors: [
          { authorId: 9, author: { id: 9, canonicalName: 'Тарас Шевченко' } },
        ],
      };

      const prismaMock = {
        book: {
          findUnique: jest.fn().mockResolvedValue(bookNoIsbn),
          findMany: jest.fn().mockResolvedValue([bookNoIsbn]),
        },
      };

      const vivatSearch = jest.fn().mockResolvedValue([
        {
          title: 'Кобзар',
          author: 'Тарас Шевченко',
          price: 260,
          link: 'https://vivat.com.ua/kobzar',
          store: 'Vivat',
          available: true,
          format: 1,
        } satisfies IBookInfo,
      ]);

      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig(),
        {
          getApiCalls: () => [
            { name: 'Vivat', service: { search: vivatSearch } },
          ],
        } as never,
        { saveBooks: jest.fn().mockResolvedValue([]) } as never,
      );

      const res = await service.refreshBook('20');
      expect(vivatSearch).toHaveBeenCalledWith('Кобзар Тарас Шевченко');
      expect(res.refresh_summary).toEqual([
        { store_name: 'Vivat', status: 'updated', error: null },
      ]);
    });
  });

  describe('4. Author Detail View (GET /api/admin/catalog/authors/:id)', () => {
    it('returns canonical author, aliases, books_count, and paginated books', async () => {
      const updated = new Date('2026-12-30T08:00:00.000Z');
      const bookRow = {
        id: 101,
        title: 'Тіні забутих предків',
        normalizedTitle: 'тіні забутих предків',
        author: 'Михайло Коцюбинський',
        phoneticAuthor: 'mihajlo kociubinskij',
        isbn: '9786176790002',
        link: 'https://vivat.com.ua/tini',
        available: true,
        updatedAt: updated,
        store: { title: 'Vivat' },
        prices: [{ price: 210, recordedAt: updated }],
        bookAuthors: [
          {
            authorId: 7,
            author: { id: 7, canonicalName: 'Михайло Коцюбинський' },
          },
        ],
      };

      const prismaMock = {
        author: {
          findUnique: jest.fn().mockResolvedValue({
            id: 7,
            canonicalName: 'Михайло Коцюбинський',
            aliases: [
              { id: 1, alias: 'Михайло Коцюбинський' },
              { id: 2, alias: 'Коцюбинський' },
            ],
          }),
        },
        bookAuthor: {
          count: jest.fn().mockResolvedValue(8),
          findMany: jest.fn().mockResolvedValue([{ bookId: 101 }]),
        },
        book: {
          findMany: jest
            .fn()
            .mockResolvedValueOnce([bookRow])
            .mockResolvedValueOnce([bookRow]),
        },
      };

      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig(),
      );

      const res = await service.getAuthorDetail('7', { page: 1, limit: 50 });

      expect(res).toEqual({
        id: '7',
        name: 'Михайло Коцюбинський',
        aliases: [
          { id: '1', alias: 'Михайло Коцюбинський' },
          { id: '2', alias: 'Коцюбинський' },
        ],
        books_count: 8,
        books: {
          page: 1,
          limit: 50,
          total: 8,
          items: [
            {
              id: '101',
              title: 'Тіні забутих предків',
              isbn: '9786176790002',
              min_price: 210,
              offers_count: 1,
              updated_at: updated.toISOString(),
            },
          ],
        },
      });
    });
  });

  describe('5. Author Alias & Transactional Author Merge', () => {
    it('adds/upserts an author alias cleanly without failing on duplicates', async () => {
      const upsert = jest.fn().mockResolvedValue({
        id: 12,
        authorId: 7,
        alias: 'М. Коцюбинський',
      });
      const prismaMock = {
        author: {
          findUnique: jest.fn().mockResolvedValue({
            id: 7,
            canonicalName: 'Михайло Коцюбинський',
          }),
        },
        authorAlias: {
          upsert,
          findMany: jest.fn().mockResolvedValue([
            { id: 1, alias: 'Михайло Коцюбинський' },
            { id: 12, alias: 'М. Коцюбинський' },
          ]),
        },
      };

      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig(),
      );
      const res = await service.addAuthorAlias('7', '  М. Коцюбинський  ');

      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            authorId_normalizedName: {
              authorId: 7,
              normalizedName: 'м коцюбинський',
            },
          },
        }),
      );
      expect(res).toEqual({
        id: '7',
        name: 'Михайло Коцюбинський',
        aliases: [
          { id: '1', alias: 'Михайло Коцюбинський' },
          { id: '12', alias: 'М. Коцюбинський' },
        ],
      });

      await expect(service.addAuthorAlias('7', '   ')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('merges source author into target inside a single transaction, avoiding duplicate book links & aliases', async () => {
      const tx = {
        author: {
          findUnique: jest
            .fn()
            .mockResolvedValueOnce({
              id: 20,
              canonicalName: 'М. Коцюбинський',
              normalizedName: 'м коцюбинський',
              phoneticKey: 'm kociubinskij',
              aliases: [
                {
                  id: 201,
                  alias: 'М. Коцюбинський',
                  normalizedName: 'м коцюбинський',
                },
                {
                  id: 202,
                  alias: 'Коцюбинський',
                  normalizedName: 'коцюбинський',
                }, // duplicates target alias
                {
                  id: 203,
                  alias: 'Mykhailo Kotsiubynsky',
                  normalizedName: 'mykhailo kotsiubynsky',
                },
              ],
              bookAuthors: [
                { bookId: 1, authorId: 20 }, // already linked to target (overlap!)
                { bookId: 2, authorId: 20 }, // moved
                { bookId: 3, authorId: 20 }, // moved
                { bookId: 4, authorId: 20 }, // moved
              ],
            })
            .mockResolvedValueOnce({
              id: 10,
              canonicalName: 'Михайло Коцюбинський',
              normalizedName: 'михайло коцюбинський',
              phoneticKey: 'mihajlo kociubinskij',
              aliases: [
                {
                  id: 101,
                  alias: 'Михайло Коцюбинський',
                  normalizedName: 'михайло коцюбинський',
                },
                {
                  id: 102,
                  alias: 'Коцюбинський',
                  normalizedName: 'коцюбинський',
                },
              ],
              bookAuthors: [{ bookId: 1, authorId: 10 }],
            }),
          delete: jest.fn().mockResolvedValue({ id: 20 }),
        },
        bookAuthor: {
          createMany: jest.fn().mockResolvedValue({ count: 3 }),
          deleteMany: jest.fn().mockResolvedValue({ count: 4 }),
        },
        book: {
          updateMany: jest.fn().mockResolvedValue({ count: 4 }),
        },
        authorAlias: {
          update: jest.fn().mockResolvedValue({}),
          delete: jest.fn().mockResolvedValue({}),
          create: jest.fn().mockResolvedValue({}),
        },
      };

      const prismaMock = {
        $transaction: jest.fn((fn: (client: typeof tx) => Promise<unknown>) =>
          fn(tx),
        ),
      };

      const service = new AdminCatalogService(
        prismaMock as never,
        makeConfig(),
      );
      const res = await service.mergeAuthors('20', '10');

      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(res).toEqual({
        ok: true,
        target_author_id: '10',
        moved_books_count: 3,
      });

      // Book 1 was already on target; only 2, 3, 4 are inserted
      expect(tx.bookAuthor.createMany).toHaveBeenCalledWith({
        data: [
          { bookId: 2, authorId: 10 },
          { bookId: 3, authorId: 10 },
          { bookId: 4, authorId: 10 },
        ],
        skipDuplicates: true,
      });
      expect(tx.bookAuthor.deleteMany).toHaveBeenCalledWith({
        where: { authorId: 20 },
      });

      // Non-duplicate aliases moved (201 & 203); duplicate alias 202 deleted
      expect(tx.authorAlias.update).toHaveBeenCalledTimes(2);
      expect(tx.authorAlias.delete).toHaveBeenCalledWith({
        where: { id: 202 },
      });
      // Source canonical name was already moved via alias 201, so no duplicate create
      expect(tx.authorAlias.create).not.toHaveBeenCalled();

      // Source author deleted
      expect(tx.author.delete).toHaveBeenCalledWith({ where: { id: 20 } });
    });

    it('adds source canonicalName as a new alias on target when source had no matching alias row', async () => {
      const tx = {
        author: {
          findUnique: jest
            .fn()
            .mockResolvedValueOnce({
              id: 30,
              canonicalName: 'Дж. К. Роулінг',
              normalizedName: 'дж к роулінг',
              phoneticKey: 'dz k rouling',
              aliases: [],
              bookAuthors: [{ bookId: 50, authorId: 30 }],
            })
            .mockResolvedValueOnce({
              id: 15,
              canonicalName: 'Джоан Роулінг',
              normalizedName: 'джоан роулінг',
              phoneticKey: 'dzoan rouling',
              aliases: [],
              bookAuthors: [],
            }),
          delete: jest.fn().mockResolvedValue({ id: 30 }),
        },
        bookAuthor: {
          createMany: jest.fn().mockResolvedValue({ count: 1 }),
          deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        book: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        authorAlias: {
          update: jest.fn(),
          delete: jest.fn(),
          create: jest.fn().mockResolvedValue({ id: 500 }),
        },
      };

      const service = new AdminCatalogService(
        {
          $transaction: jest.fn((fn: (client: typeof tx) => Promise<unknown>) =>
            fn(tx),
          ),
        } as never,
        makeConfig(),
      );

      const res = await service.mergeAuthors('30', '15');
      expect(res).toEqual({
        ok: true,
        target_author_id: '15',
        moved_books_count: 1,
      });
      expect(tx.authorAlias.create).toHaveBeenCalledWith({
        data: {
          authorId: 15,
          alias: 'Дж. К. Роулінг',
          normalizedName: 'дж к роулінг',
          phoneticKey: expect.any(String) as string,
        },
      });
    });

    it('rejects merging an author into itself and handles missing authors with 404', async () => {
      const tx = {
        author: {
          findUnique: jest.fn().mockResolvedValue(null),
        },
      };
      const service = new AdminCatalogService(
        {
          $transaction: jest.fn((fn: (client: typeof tx) => Promise<unknown>) =>
            fn(tx),
          ),
        } as never,
        makeConfig(),
      );

      await expect(service.mergeAuthors('10', '10')).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.mergeAuthors('10', '999')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('6. AuthorCatalogService harvesting BookAuthor links & respecting merged aliases', () => {
    it('attaches scraped books to an existing merged alias target author and upserts BookAuthor', async () => {
      const bookAuthorUpsert = jest.fn().mockResolvedValue({});
      const authorUpsert = jest.fn();
      const prismaMock = {
        authorAlias: {
          findFirst: jest.fn().mockResolvedValue({ authorId: 10 }),
          upsert: jest.fn().mockResolvedValue({}),
        },
        author: {
          upsert: authorUpsert,
        },
        bookAuthor: {
          upsert: bookAuthorUpsert,
        },
      };

      const catalog = new AuthorCatalogService(prismaMock as never);
      const count = await catalog.harvestAuthorsFromBooks([
        { id: 77, author: 'М. Коцюбинський' },
      ]);

      expect(count).toBe(1);
      // Did NOT recreate duplicate author because alias matched authorId 10
      expect(authorUpsert).not.toHaveBeenCalled();
      expect(bookAuthorUpsert).toHaveBeenCalledWith({
        where: { bookId_authorId: { bookId: 77, authorId: 10 } },
        update: {},
        create: { bookId: 77, authorId: 10 },
      });
    });
  });

  describe('7. AdminController wiring & AdminAuthGuard protection', () => {
    it('delegates all /api/admin/catalog/* routes to AdminCatalogService and enforces ADMIN_SECRET guard', async () => {
      const catalogMock = {
        parseSearchQuery: jest.fn().mockReturnValue({
          q: 'test',
          type: 'all',
          filter: 'all',
          page: 1,
          limit: 30,
        }),
        searchCatalog: jest.fn().mockResolvedValue({
          page: 1,
          limit: 30,
          books: { total: 0, items: [] },
          authors: { total: 0, items: [] },
        }),
        getBookDetail: jest.fn().mockResolvedValue({
          id: '1',
          title: 'Book',
          isbn: null,
          authors: [],
          updated_at: '2026-12-30T00:00:00.000Z',
          offers: [],
        }),
        refreshBook: jest.fn().mockResolvedValue({
          id: '1',
          title: 'Book',
          isbn: null,
          authors: [],
          updated_at: '2026-12-30T00:00:00.000Z',
          offers: [],
          refresh_summary: [],
        }),
        parseAuthorDetailQuery: jest
          .fn()
          .mockReturnValue({ page: 1, limit: 50 }),
        getAuthorDetail: jest.fn().mockResolvedValue({
          id: '2',
          name: 'Author',
          aliases: [],
          books_count: 0,
          books: { page: 1, limit: 50, total: 0, items: [] },
        }),
        addAuthorAlias: jest.fn().mockResolvedValue({
          id: '2',
          name: 'Author',
          aliases: [{ id: '1', alias: 'Alias' }],
        }),
        mergeAuthors: jest.fn().mockResolvedValue({
          ok: true,
          target_author_id: '2',
          moved_books_count: 1,
        }),
      };

      const controller = new AdminController(
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        undefined,
        undefined,
        catalogMock as never,
      );

      await controller.searchCatalog('test', 'all', 'all', '1', '30');
      await controller.getCatalogBook('1');
      await controller.refreshCatalogBook('1');
      await controller.getCatalogAuthor('2', '1', '50');
      await controller.addCatalogAuthorAlias('2', { alias: 'Alias' });
      await controller.mergeCatalogAuthors({
        source_author_id: '3',
        target_author_id: '2',
      });

      expect(catalogMock.searchCatalog).toHaveBeenCalledTimes(1);
      expect(catalogMock.getBookDetail).toHaveBeenCalledWith('1');
      expect(catalogMock.refreshBook).toHaveBeenCalledWith('1');
      expect(catalogMock.getAuthorDetail).toHaveBeenCalledWith('2', {
        page: 1,
        limit: 50,
      });
      expect(catalogMock.addAuthorAlias).toHaveBeenCalledWith('2', 'Alias');
      expect(catalogMock.mergeAuthors).toHaveBeenCalledWith('3', '2');

      // Guard verification on AdminController
      const guard = new AdminAuthGuard(
        makeConfig({ ADMIN_SECRET: 'super-secret-token' }),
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

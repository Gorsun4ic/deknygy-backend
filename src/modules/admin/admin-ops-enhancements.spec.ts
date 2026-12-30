import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { SearchStatus } from '@prisma/client';
import { AdminController } from './admin.controller';
import { AdminAnalyticsService } from './services/admin-analytics.service';
import { AdminBroadcastService } from './services/admin-broadcast.service';
import { AdminFeedbackService } from './services/admin-feedback.service';
import { AdminTelegramService } from './services/admin-telegram.service';
import { AdminUsersService } from './services/admin-users.service';
import { BooksService } from '../books/books.service';
import { BooksRepository } from '../books/books.repository';
import { AuthorCatalogService } from '../books/catalog/author-catalog.service';
import { CatalogCacheService } from '../books/catalog/catalog-cache.service';
import { SearchSynonymsService } from '../books/catalog/search-synonyms.service';
import { StoreCircuitBreakerService } from '../books/resilience/circuit-breaker.service';
import { toPhoneticKey } from '../books/utils/phonetic.util';
import { StoreHealthService } from '../health-check/store-health.service';
import { TelegramAlertService } from '../health-check/telegram-alert.service';
import { PrismaService } from '../prisma/prisma.service';
import { type IBookInfo } from '../common/interfaces/api/book.info';

function createMockConfig(
  envMap: Record<string, string | undefined>,
): ConfigService {
  return {
    get: jest.fn((key: string) => envMap[key]),
  } as unknown as ConfigService;
}

function createEmptyStoreMock() {
  return { search: jest.fn().mockResolvedValue([]) };
}

describe('Admin Ops Enhancements (Exclusion, Drilldown, Debugger, Synonyms, Health Metrics, Broadcast History)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.clearAllMocks();
  });

  describe('1. Global Admin Exclusion (EXCLUDED_USER_IDS)', () => {
    it('reads comma-separated EXCLUDED_USER_IDS and falls back to ADMIN_CHAT_ID when unset', () => {
      delete process.env.EXCLUDED_USER_IDS;
      delete process.env.ADMIN_CHAT_ID;

      const withExcluded = new AdminTelegramService(
        { post: jest.fn() } as unknown as HttpService,
        createMockConfig({
          EXCLUDED_USER_IDS: '111001, 222002, invalid_id, 111001',
          ADMIN_CHAT_ID: '999999',
        }),
      );
      expect(withExcluded.getExcludedUserBigInts()).toEqual([
        BigInt('111001'),
        BigInt('222002'),
      ]);

      const withFallback = new AdminTelegramService(
        { post: jest.fn() } as unknown as HttpService,
        createMockConfig({
          EXCLUDED_USER_IDS: '',
          ADMIN_CHAT_ID: '999999',
        }),
      );
      expect(withFallback.getExcludedUserBigInts()).toEqual([BigInt('999999')]);
    });

    it('applies EXCLUDED_USER_IDS globally to analytics, failed-queries, query-distribution, top users, and daily-searches, while keeping lookup/searches open', async () => {
      const queryRaw = jest.fn().mockResolvedValue([]);
      const feedbackCount = jest.fn().mockResolvedValue(0);
      const searchLogFindMany = jest.fn().mockResolvedValue([]);
      const searchLogCount = jest.fn().mockResolvedValue(0);
      const userFindUnique = jest.fn().mockResolvedValue({
        id: BigInt(1),
        telegramId: BigInt(777001),
        username: 'admin_user',
        firstSeen: new Date('2026-01-01T00:00:00.000Z'),
        lastActive: new Date('2026-12-30T00:00:00.000Z'),
      });
      const searchLogFindFirst = jest.fn().mockResolvedValue(null);

      const mockPrisma = {
        $queryRaw: queryRaw,
        feedback: { count: feedbackCount },
        searchLog: {
          findMany: searchLogFindMany,
          count: searchLogCount,
          findFirst: searchLogFindFirst,
        },
        user: { findUnique: userFindUnique, findFirst: jest.fn() },
      } as unknown as PrismaService;

      const telegramService = new AdminTelegramService(
        { post: jest.fn() } as unknown as HttpService,
        createMockConfig({ EXCLUDED_USER_IDS: '777001, 777002' }),
      );

      const analytics = new AdminAnalyticsService(mockPrisma, telegramService);
      const users = new AdminUsersService(mockPrisma, telegramService);

      await analytics.getAnalytics('daily', new Date('2026-12-30T12:00:00Z'));
      await analytics.getAnalytics(
        'all_time',
        new Date('2026-12-30T12:00:00Z'),
      );
      await analytics.getFailedQueries({ days: 30, limit: 50 });
      await analytics.getQueryDistribution(false);
      await users.getTopUsers({
        limit: 20,
        period: 'all_time',
        excludeAdmin: false,
      });

      // Every $queryRaw invocation should bind the excluded user BigInts in SQL values
      expect(queryRaw).toHaveBeenCalled();
      for (const call of queryRaw.mock.calls as Array<
        [{ values?: unknown[] }]
      >) {
        const sqlArg = call[0];
        expect(sqlArg.values).toContain(BigInt('777001'));
        expect(sqlArg.values).toContain(BigInt('777002'));
      }

      // all_time feedback count excludes excluded user IDs
      expect(feedbackCount).toHaveBeenCalledWith({
        where: {
          user: {
            telegramId: { notIn: [BigInt('777001'), BigInt('777002')] },
          },
        },
      });

      // Exception: lookupUser & getUserSearches MUST still inspect excluded admin user
      const lookedUp = await users.lookupUser('777001');
      expect(lookedUp.user_id).toBe('777001');
      expect(lookedUp.username).toBe('admin_user');

      const history = await users.getUserSearches('777001', {
        page: 1,
        limit: 20,
      });
      expect(history.total).toBe(0);
    });
  });

  describe('2. Daily Search Drilldown (GET /api/admin/analytics/daily-searches)', () => {
    it('returns paginated newest-first search logs for a calendar day excluding EXCLUDED_USER_IDS', async () => {
      const findMany = jest.fn().mockResolvedValue([
        {
          id: 102,
          userId: BigInt(10),
          resultCount: 0,
          status: SearchStatus.FAILED,
          searchedAt: new Date('2026-12-30T14:22:00.000Z'),
          user: { telegramId: BigInt(5001), username: 'olena' },
          query: { query: 'timeout book' },
        },
        {
          id: 101,
          userId: BigInt(11),
          resultCount: 3,
          status: SearchStatus.SUCCESS,
          searchedAt: new Date('2026-12-30T09:10:00.000Z'),
          user: { telegramId: BigInt(5002), username: null },
          query: { query: 'державець' },
        },
      ]);
      const count = jest.fn().mockResolvedValue(42);

      const mockPrisma = {
        searchLog: { findMany, count },
      } as unknown as PrismaService;

      const telegramService = new AdminTelegramService(
        { post: jest.fn() } as unknown as HttpService,
        createMockConfig({ EXCLUDED_USER_IDS: '900001' }),
      );
      const service = new AdminAnalyticsService(mockPrisma, telegramService);

      const params = service.parseDailySearchesParams({
        date: '2026-12-30',
        status: 'all',
        page: '1',
        limit: '50',
      });
      const res = await service.getDailySearches(params);

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            searchedAt: {
              gte: new Date('2026-12-30T00:00:00.000Z'),
              lt: new Date('2026-12-31T00:00:00.000Z'),
            },
            user: { telegramId: { notIn: [BigInt('900001')] } },
          },
          orderBy: [{ searchedAt: 'desc' }, { id: 'desc' }],
          skip: 0,
          take: 50,
        }),
      );

      expect(res).toEqual({
        date: '2026-12-30',
        total: 42,
        page: 1,
        limit: 50,
        items: [
          {
            id: '102',
            user_id: '5001',
            username: 'olena',
            query: 'timeout book',
            results_count: 0,
            status: 'error',
            created_at: '2026-12-30T14:22:00.000Z',
          },
          {
            id: '101',
            user_id: '5002',
            username: null,
            query: 'державець',
            results_count: 3,
            status: 'success',
            created_at: '2026-12-30T09:10:00.000Z',
          },
        ],
      });

      // Validate bad inputs
      expect(() =>
        service.parseDailySearchesParams({ date: '2026-02-31' }),
      ).toThrow(BadRequestException);
      expect(() =>
        service.parseDailySearchesParams({ date: '30-12-2026' }),
      ).toThrow(BadRequestException);
      expect(() =>
        service.parseDailySearchesParams({ status: 'success' }),
      ).toThrow(BadRequestException);
    });
  });

  describe('3. Search Pipeline Debugger (POST /api/admin/search/debug)', () => {
    it('runs a dry-run trace with normalization, synonym, local author & local DB hit WITHOUT logging to user analytics', async () => {
      const now = new Date();
      const searchLogMock = {
        logSearch: jest.fn(),
        logUnsuccessfulSearch: jest.fn(),
      };
      const yakabooSearchMock = jest.fn().mockResolvedValue([]);
      const yakabooAuthorMock = jest.fn().mockResolvedValue([]);

      const prismaMock = {
        searchSynonym: {
          findMany: jest.fn().mockResolvedValue([
            {
              sourceTerm: 'інтермеццо',
              targetTerm: 'інтермецо',
            },
          ]),
        },
        authorAlias: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 1,
              alias: 'Коцюбинський',
              normalizedName: 'коцюбинський',
              phoneticKey: toPhoneticKey('коцюбинський'),
              author: {
                id: 10,
                canonicalName: 'Михайло Коцюбинський',
              },
            },
          ]),
        },
        book: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 55,
              title: 'Intermezzo',
              author: 'Михайло Коцюбинський',
              isbn: '9786176791454',
              publisher: 'Віхола',
              link: 'https://vivat.com.ua/intermezzo',
              available: true,
              updatedAt: now,
              store: { title: 'Vivat' },
              format: { title: 'Physical' },
              prices: [{ price: 240, recordedAt: now }],
            },
          ]),
        },
        $queryRaw: jest.fn().mockResolvedValue([]),
      } as unknown as PrismaService;

      const redisMock = {
        checkRateLimit: jest.fn().mockResolvedValue(true),
        getRemainingRequests: jest.fn().mockResolvedValue(20),
        get: jest.fn().mockResolvedValue(null),
        set: jest.fn().mockResolvedValue('OK'),
        getJson: jest.fn().mockResolvedValue(null),
        setJson: jest.fn().mockResolvedValue(undefined),
        del: jest.fn().mockResolvedValue(1),
      };

      const loggerMock = {
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      } as unknown as Logger;

      const authorCatalog = new AuthorCatalogService(prismaMock);
      const catalogCache = new CatalogCacheService(
        prismaMock,
        redisMock as never,
      );
      const synonymsService = new SearchSynonymsService(
        prismaMock,
        redisMock as never,
      );
      const booksRepository = new BooksRepository(
        prismaMock,
        loggerMock,
        authorCatalog,
      );
      const saveBooksSpy = jest.spyOn(booksRepository, 'saveBooks');

      const booksService = new BooksService(
        {
          search: yakabooSearchMock,
          searchByIsbn: jest.fn().mockResolvedValue([]),
          searchByAuthor: yakabooAuthorMock,
        } as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        loggerMock,
        redisMock as never,
        booksRepository,
        searchLogMock as never,
        { logCacheHit: jest.fn() } as never,
        new StoreCircuitBreakerService(),
        catalogCache,
        authorCatalog,
        synonymsService,
      );

      const trace = await booksService.debugSearchPipeline(
        '1️⃣коцюбинський інтермеццо',
      );

      expect(trace.raw_query).toBe('1️⃣коцюбинський інтермеццо');
      expect(trace.normalized_query).toBe('коцюбинський інтермецо');
      expect(trace.synonym_applied).toBe('інтермеццо -> інтермецо');
      expect(trace.phonetic_key).toBe(toPhoneticKey('коцюбинський інтермецо'));
      expect(trace.detected_isbn).toBeNull();
      expect(trace.local_author_match).toBe('Михайло Коцюбинський');
      expect(trace.local_db_hit).toBe(true);
      expect(trace.yakaboo_called).toBe(false);
      expect(typeof trace.total_latency_ms).toBe('number');

      const vivatTrace = trace.stores.find((s) => s.store_name === 'Vivat');
      expect(vivatTrace).toEqual(
        expect.objectContaining({
          store_name: 'Vivat',
          source: 'cache',
          results_count: 1,
          error: null,
        }),
      );

      // Dry-run MUST NOT log analytics, touch rate limit, or save books
      expect(searchLogMock.logSearch).not.toHaveBeenCalled();
      expect(searchLogMock.logUnsuccessfulSearch).not.toHaveBeenCalled();
      expect(redisMock.checkRateLimit).not.toHaveBeenCalled();
      expect(saveBooksSpy).not.toHaveBeenCalled();
      expect(yakabooSearchMock).not.toHaveBeenCalled();
      expect(yakabooAuthorMock).not.toHaveBeenCalled();

      await expect(booksService.debugSearchPipeline('   ')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('4. Search Synonyms CRUD & Pre-Search Rewrite', () => {
    it('lists, upserts, invalidates cache, resolves synonyms, and deletes records', async () => {
      const store = new Map<
        number,
        { id: number; sourceTerm: string; targetTerm: string; createdAt: Date }
      >();
      let seq = 1;

      const mockPrisma = {
        searchSynonym: {
          findMany: jest.fn(() => Promise.resolve(Array.from(store.values()))),
          upsert: jest.fn(
            ({
              where,
              create,
              update,
            }: {
              where: { sourceTerm: string };
              create: { sourceTerm: string; targetTerm: string };
              update: { targetTerm: string };
            }) => {
              const existing = Array.from(store.values()).find(
                (item) => item.sourceTerm === where.sourceTerm,
              );
              if (existing) {
                existing.targetTerm = update.targetTerm;
                return Promise.resolve(existing);
              }
              const row = {
                id: seq++,
                sourceTerm: create.sourceTerm,
                targetTerm: create.targetTerm,
                createdAt: new Date('2026-12-30T10:00:00.000Z'),
              };
              store.set(row.id, row);
              return Promise.resolve(row);
            },
          ),
          findUnique: jest.fn(({ where }: { where: { id: number } }) =>
            Promise.resolve(store.get(where.id) ?? null),
          ),
          delete: jest.fn(({ where }: { where: { id: number } }) => {
            store.delete(where.id);
            return Promise.resolve({});
          }),
        },
      } as unknown as PrismaService;

      const redisDel = jest.fn().mockResolvedValue(1);
      const redisMock = {
        getJson: jest.fn().mockResolvedValue(null),
        setJson: jest.fn().mockResolvedValue(undefined),
        del: redisDel,
      };

      const synonyms = new SearchSynonymsService(
        mockPrisma,
        redisMock as never,
      );

      const created = await synonyms.upsertSynonym('ГП', 'Гаррі Поттер');
      expect(created).toEqual({
        id: 1,
        source_term: 'гп',
        target_term: 'Гаррі Поттер',
        created_at: '2026-12-30T10:00:00.000Z',
      });
      expect(redisDel).toHaveBeenCalledTimes(1);

      const list = await synonyms.listSynonyms();
      expect(list).toHaveLength(1);

      // Exact match and phrase match
      const exactRes = await synonyms.resolveSynonym('гп');
      expect(exactRes.rewrittenQuery).toBe('гаррі поттер');
      expect(exactRes.appliedSynonym?.source_term).toBe('гп');

      const phraseRes = await synonyms.resolveSynonym('гп філософський камінь');
      expect(phraseRes.rewrittenQuery).toBe('гаррі поттер філософський камінь');

      // Delete invalidates cache
      const deleted = await synonyms.deleteSynonym('1');
      expect(deleted).toEqual({ ok: true });
      expect(redisDel).toHaveBeenCalledTimes(2);

      await expect(synonyms.deleteSynonym('999')).rejects.toThrow(
        NotFoundException,
      );
      await expect(synonyms.deleteSynonym('abc')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rewrites incoming user queries via SearchSynonymsService before searching stores', async () => {
      const harryBook: IBookInfo = {
        title: 'Гаррі Поттер і філософський камінь',
        author: 'Джоан Роулінг',
        price: 420,
        link: 'https://vivat.com.ua/harry-potter',
        store: 'Vivat',
        available: true,
        format: 1,
      };
      const vivatSearch = jest.fn().mockResolvedValue([harryBook]);
      const prismaMock = {
        query: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ id: 1, query: 'гаррі поттер' }),
          create: jest.fn().mockResolvedValue({ id: 1, query: 'гаррі поттер' }),
        },
        store: { upsert: jest.fn().mockResolvedValue({ id: 1 }) },
        format: { upsert: jest.fn().mockResolvedValue({ id: 1 }) },
        book: {
          findMany: jest.fn().mockResolvedValue([]),
          upsert: jest.fn().mockResolvedValue({ id: 1 }),
        },
        bookPrice: { create: jest.fn().mockResolvedValue({ id: 1 }) },
        authorAlias: { findMany: jest.fn().mockResolvedValue([]) },
        searchSynonym: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { sourceTerm: 'гп', targetTerm: 'Гаррі Поттер' },
            ]),
        },
        $queryRaw: jest.fn().mockResolvedValue([]),
      } as unknown as PrismaService;

      const redisMock = {
        checkRateLimit: jest.fn().mockResolvedValue(true),
        getRemainingRequests: jest.fn().mockResolvedValue(20),
        get: jest.fn().mockResolvedValue(null),
        set: jest.fn().mockResolvedValue('OK'),
        getJson: jest.fn().mockResolvedValue(null),
        setJson: jest.fn().mockResolvedValue(undefined),
        del: jest.fn().mockResolvedValue(1),
      };

      const loggerMock = {
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      } as unknown as Logger;

      const synonyms = new SearchSynonymsService(
        prismaMock,
        redisMock as never,
      );
      const booksService = new BooksService(
        {
          search: jest.fn().mockResolvedValue([]),
          searchByIsbn: jest.fn().mockResolvedValue([]),
          searchByAuthor: jest.fn().mockResolvedValue([]),
        } as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        { search: vivatSearch } as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        createEmptyStoreMock() as never,
        loggerMock,
        redisMock as never,
        new BooksRepository(prismaMock, loggerMock),
        {
          logSearch: jest.fn().mockResolvedValue(undefined),
          logUnsuccessfulSearch: jest.fn().mockResolvedValue(undefined),
        } as never,
        { logCacheHit: jest.fn() } as never,
        new StoreCircuitBreakerService(),
        new CatalogCacheService(prismaMock, redisMock as never),
        new AuthorCatalogService(prismaMock),
        synonyms,
      );

      const results = await booksService.searchBook(BigInt(12345), 'гп');
      expect(vivatSearch).toHaveBeenCalledWith('гаррі поттер');
      expect(results.length).toBeGreaterThan(0);
    });
  });

  describe('5. Cache Hit Rate & Store Latency on /api/admin/health', () => {
    it('returns cache_hit_rate_24h (0-100) and per-store avg_latency_ms + p95_latency_ms', async () => {
      const mockPrisma = {
        searchLog: {
          count: jest
            .fn()
            .mockResolvedValueOnce(200) // total last 24h
            .mockResolvedValueOnce(135), // servedFromCache=true last 24h -> 67.5%
        },
        storeHealthSnapshot: {
          findMany: jest.fn().mockResolvedValue([
            {
              storeName: 'Vivat',
              status: 'ok',
              lastCheckedAt: new Date('2026-12-30T10:00:00.000Z'),
              errorRate: 0,
              avgLatencyMs: 210,
              p95LatencyMs: 390,
              lastErrorSnippet: null,
            },
          ]),
          upsert: jest.fn(),
        },
      } as unknown as PrismaService;

      const health = new StoreHealthService(
        { getApiCalls: jest.fn(() => []) } as unknown as BooksService,
        { sendStoreHealthAlert: jest.fn() } as unknown as TelegramAlertService,
        createMockConfig({}),
        mockPrisma,
      );

      const summary = await health.getAdminHealthSummary();
      expect(summary.cache_hit_rate_24h).toBe(67.5);
      expect(summary.stores[0]).toEqual({
        store_name: 'Vivat',
        status: 'ok',
        last_checked_at: '2026-12-30T10:00:00.000Z',
        error_rate: 0,
        avg_latency_ms: 210,
        p95_latency_ms: 390,
        last_error_snippet: null,
      });
    });
  });

  describe('6. Broadcast History Log & AdminController Wiring', () => {
    it('returns paginated broadcast history in the exact required schema', async () => {
      const findMany = jest.fn().mockResolvedValue([
        {
          id: 'job-99',
          segment: 'multi_query_users',
          messageText: 'Нові книги вже у пошуку!',
          parseMode: 'HTML',
          status: 'completed',
          total: 4718,
          sent: 4100,
          failed: 18,
          blockedByUser: 600,
          errorMessage: null,
          dryRun: false,
          startedAt: new Date('2026-12-29T10:00:00.000Z'),
          finishedAt: new Date('2026-12-29T10:04:00.000Z'),
          createdAt: new Date('2026-12-29T09:59:55.000Z'),
        },
      ]);
      const count = jest.fn().mockResolvedValue(5);

      const service = new AdminBroadcastService(
        { broadcastJob: { findMany, count } } as unknown as PrismaService,
        { post: jest.fn() } as unknown as HttpService,
        createMockConfig({}),
      );

      const params = service.parseHistoryQuery({ page: '1', limit: '20' });
      const res = await service.getHistory(params);

      expect(res).toEqual({
        total: 5,
        page: 1,
        limit: 20,
        items: [
          {
            id: 'job-99',
            segment: 'multi_query_users',
            message_text: 'Нові книги вже у пошуку!',
            status: 'completed',
            total: 4718,
            sent: 4100,
            failed: 18,
            blocked_by_user: 600,
            started_at: '2026-12-29T10:00:00.000Z',
            finished_at: '2026-12-29T10:04:00.000Z',
          },
        ],
      });
    });

    it('wires all new endpoints cleanly on AdminController', async () => {
      const dailyResp = {
        date: '2026-12-30',
        total: 0,
        page: 1,
        limit: 50,
        items: [],
      };
      const debugResp = {
        raw_query: '1984',
        normalized_query: '1984',
        synonym_applied: null,
        phonetic_key: '1984',
        detected_isbn: null,
        local_author_match: null,
        local_db_hit: false,
        yakaboo_called: true,
        total_latency_ms: 12,
        stores: [],
      };
      const synonymItem = {
        id: 1,
        source_term: 'гп',
        target_term: 'Гаррі Поттер',
        created_at: '2026-12-30T00:00:00.000Z',
      };
      const historyResp = { total: 0, page: 1, limit: 20, items: [] };

      const controller = new AdminController(
        {} as StoreHealthService,
        {
          parseDailySearchesParams: jest.fn().mockReturnValue({
            date: '2026-12-30',
            status: 'all',
            page: 1,
            limit: 50,
          }),
          getDailySearches: jest.fn().mockResolvedValue(dailyResp),
        } as unknown as AdminAnalyticsService,
        {} as AdminFeedbackService,
        {
          parseHistoryQuery: jest.fn().mockReturnValue({ page: 1, limit: 20 }),
          getHistory: jest.fn().mockResolvedValue(historyResp),
        } as unknown as AdminBroadcastService,
        {} as AdminUsersService,
        {
          debugSearchPipeline: jest.fn().mockResolvedValue(debugResp),
        } as unknown as BooksService,
        {
          listSynonyms: jest.fn().mockResolvedValue([synonymItem]),
          upsertSynonym: jest.fn().mockResolvedValue(synonymItem),
          deleteSynonym: jest.fn().mockResolvedValue({ ok: true }),
        } as unknown as SearchSynonymsService,
      );

      expect(
        await controller.getDailySearches('2026-12-30', 'all', '1', '50'),
      ).toEqual(dailyResp);
      expect(await controller.debugSearch({ query: '1984' })).toEqual(
        debugResp,
      );
      expect(await controller.listSynonyms()).toEqual([synonymItem]);
      expect(
        await controller.createOrUpdateSynonym({
          source_term: 'гп',
          target_term: 'Гаррі Поттер',
        }),
      ).toEqual(synonymItem);
      expect(await controller.deleteSynonym('1')).toEqual({ ok: true });
      expect(await controller.getBroadcastHistory('1', '20')).toEqual(
        historyResp,
      );
    });
  });
});

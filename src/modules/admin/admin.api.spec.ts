import {
  BadRequestException,
  ExecutionContext,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { of, throwError } from 'rxjs';
import { AdminController } from './admin.controller';
import { AdminExceptionFilter } from './filters/admin-exception.filter';
import {
  AdminAuthGuard,
  constantTimeTokenEquals,
} from './guards/admin-auth.guard';
import {
  AdminAnalyticsService,
  buildAnalyticsWindow,
} from './services/admin-analytics.service';
import { AdminBroadcastService } from './services/admin-broadcast.service';
import { AdminFeedbackService } from './services/admin-feedback.service';
import { KeyAuthGuard } from '../auth/key-auth.guard';
import { BooksService } from '../books/books.service';
import {
  StoreHealthService,
  classifyStoreStatus,
} from '../health-check/store-health.service';
import { TelegramAlertService } from '../health-check/telegram-alert.service';
import { PrismaService } from '../prisma/prisma.service';

function createMockConfig(
  envMap: Record<string, string | undefined>,
): ConfigService {
  return {
    get: jest.fn((key: string) => envMap[key]),
  } as unknown as ConfigService;
}

function createMockExecutionContext(request: {
  method?: string;
  originalUrl?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
}): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as unknown as ExecutionContext;
}

describe('Ops Admin REST API (/api/admin/*)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.clearAllMocks();
  });

  describe('Auth Guard & KeyAuthGuard isolation', () => {
    it('compares tokens in constant time and rejects mismatches', () => {
      expect(constantTimeTokenEquals('super-secret', 'super-secret')).toBe(
        true,
      );
      expect(constantTimeTokenEquals('super-secret', 'super-secrex')).toBe(
        false,
      );
      expect(constantTimeTokenEquals('short', 'much-longer-token')).toBe(false);
    });

    it('rejects requests when ADMIN_SECRET is not configured (fail closed)', () => {
      delete process.env.ADMIN_SECRET;
      const guard = new AdminAuthGuard(createMockConfig({}));
      const ctx = createMockExecutionContext({
        method: 'GET',
        headers: { authorization: 'Bearer anything' },
      });

      expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
    });

    it('rejects missing or invalid Bearer tokens and accepts matching ADMIN_SECRET', () => {
      const guard = new AdminAuthGuard(
        createMockConfig({ ADMIN_SECRET: 'ops-secret-42' }),
      );

      expect(() =>
        guard.canActivate(
          createMockExecutionContext({ method: 'GET', headers: {} }),
        ),
      ).toThrow(UnauthorizedException);

      expect(() =>
        guard.canActivate(
          createMockExecutionContext({
            method: 'GET',
            headers: { authorization: 'Basic ops-secret-42' },
          }),
        ),
      ).toThrow(UnauthorizedException);

      expect(() =>
        guard.canActivate(
          createMockExecutionContext({
            method: 'GET',
            headers: { authorization: 'Bearer wrong-token' },
          }),
        ),
      ).toThrow(UnauthorizedException);

      expect(
        guard.canActivate(
          createMockExecutionContext({
            method: 'GET',
            headers: { authorization: 'Bearer ops-secret-42' },
          }),
        ),
      ).toBe(true);

      expect(
        guard.canActivate(
          createMockExecutionContext({ method: 'OPTIONS', headers: {} }),
        ),
      ).toBe(true);
    });

    it('lets KeyAuthGuard pass /api/admin/* through to AdminAuthGuard while keeping x-api-key on legacy routes', () => {
      const keyGuard = new KeyAuthGuard(
        createMockConfig({ API_SECURE_TOKEN: 'legacy-key' }),
      );

      expect(
        keyGuard.canActivate(
          createMockExecutionContext({
            method: 'GET',
            originalUrl: '/api/admin/health',
            headers: {},
          }),
        ),
      ).toBe(true);

      expect(() =>
        keyGuard.canActivate(
          createMockExecutionContext({
            method: 'GET',
            originalUrl: '/books',
            headers: {},
          }),
        ),
      ).toThrow(UnauthorizedException);

      expect(
        keyGuard.canActivate(
          createMockExecutionContext({
            method: 'GET',
            originalUrl: '/books',
            headers: { 'x-api-key': 'legacy-key' },
          }),
        ),
      ).toBe(true);
    });
  });

  describe('AdminExceptionFilter error format', () => {
    it('formats 400, 401, 404, and 500 responses as { error: message } for /api/admin/*', () => {
      const filter = new AdminExceptionFilter();

      const cases: Array<{
        exception: unknown;
        expectedStatus: number;
        expectedMsg: string;
      }> = [
        {
          exception: new BadRequestException('Invalid range'),
          expectedStatus: HttpStatus.BAD_REQUEST,
          expectedMsg: 'Invalid range',
        },
        {
          exception: new UnauthorizedException('Unauthorized'),
          expectedStatus: HttpStatus.UNAUTHORIZED,
          expectedMsg: 'Unauthorized',
        },
        {
          exception: new NotFoundException('Not found'),
          expectedStatus: HttpStatus.NOT_FOUND,
          expectedMsg: 'Not found',
        },
        {
          exception: new HttpException('Custom boom', HttpStatus.BAD_REQUEST),
          expectedStatus: HttpStatus.BAD_REQUEST,
          expectedMsg: 'Custom boom',
        },
        {
          exception: new Error('Database connection failed'),
          expectedStatus: HttpStatus.INTERNAL_SERVER_ERROR,
          expectedMsg: 'Internal server error',
        },
      ];

      for (const c of cases) {
        const jsonMock = jest.fn();
        const statusMock = jest.fn().mockReturnValue({ json: jsonMock });
        const host = {
          switchToHttp: () => ({
            getRequest: () => ({ originalUrl: '/api/admin/analytics' }),
            getResponse: () => ({ status: statusMock }),
          }),
        };

        filter.catch(c.exception, host as never);
        expect(statusMock).toHaveBeenCalledWith(c.expectedStatus);
        expect(jsonMock).toHaveBeenCalledWith({ error: c.expectedMsg });
      }
    });
  });

  describe('Scraper Health (/api/admin/health & /api/admin/health/run)', () => {
    it('reads persisted StoreHealthSnapshot records and formats them to contract', async () => {
      const findMany = jest.fn().mockResolvedValue([
        {
          storeName: 'BookYe',
          status: 'degraded',
          lastCheckedAt: new Date('2026-04-10T10:00:00.000Z'),
          errorRate: 0.4,
          avgLatencyMs: 620,
          lastErrorSnippet: 'HTTP 429 Too Many Requests',
        },
        {
          storeName: 'Vivat',
          status: 'ok',
          lastCheckedAt: new Date('2026-04-10T10:05:00.000Z'),
          errorRate: 0,
          avgLatencyMs: 280,
          lastErrorSnippet: null,
        },
      ]);

      const mockPrisma = {
        storeHealthSnapshot: { findMany, upsert: jest.fn() },
      } as unknown as PrismaService;

      const mockBooks = {
        getApiCalls: jest.fn(() => []),
      } as unknown as BooksService;
      const mockAlert = {
        sendStoreHealthAlert: jest.fn(),
      } as unknown as TelegramAlertService;

      const service = new StoreHealthService(
        mockBooks,
        mockAlert,
        createMockConfig({}),
        mockPrisma,
      );

      const summary = await service.getAdminHealthSummary();
      expect(summary.checked_at).toBe('2026-04-10T10:05:00.000Z');
      expect(summary.stores).toEqual([
        {
          store_name: 'BookYe',
          status: 'degraded',
          last_checked_at: '2026-04-10T10:00:00.000Z',
          error_rate: 0.4,
          avg_latency_ms: 620,
          last_error_snippet: 'HTTP 429 Too Many Requests',
        },
        {
          store_name: 'Vivat',
          status: 'ok',
          last_checked_at: '2026-04-10T10:05:00.000Z',
          error_rate: 0,
          avg_latency_ms: 280,
          last_error_snippet: null,
        },
      ]);
    });

    it('runs on-demand smoke test, persists snapshots, and classifies ok / degraded / down', async () => {
      const upsert = jest.fn().mockResolvedValue({});
      const mockPrisma = {
        storeHealthSnapshot: { findMany: jest.fn(), upsert },
      } as unknown as PrismaService;

      let degradedCalls = 0;
      const mockBooks = {
        getApiCalls: jest.fn(() => [
          {
            name: 'Vivat',
            service: {
              search: jest.fn().mockResolvedValue([{ title: 'Кобзар' }]),
            },
          },
          {
            name: 'KSD',
            service: {
              search: jest.fn().mockImplementation(() => {
                degradedCalls += 1;
                if (degradedCalls === 1) {
                  return Promise.resolve([{ title: '1984' }]);
                }
                return Promise.reject(
                  new Error('Request failed with status 502'),
                );
              }),
            },
          },
          {
            name: 'DownStore',
            service: {
              search: jest
                .fn()
                .mockRejectedValue(new Error('HTTP 503 Service Unavailable')),
            },
          },
        ]),
      } as unknown as BooksService;

      const mockAlert = {
        sendStoreHealthAlert: jest.fn().mockResolvedValue(false),
      } as unknown as TelegramAlertService;

      const service = new StoreHealthService(
        mockBooks,
        mockAlert,
        createMockConfig({}),
        mockPrisma,
      );

      const res = await service.runAndGetAdminHealth({
        sendAlerts: false,
        queries: [
          { query: 'Кобзар', category: 'popular_title', note: 'classic' },
          { query: '1984', category: 'popular_title', note: 'bestseller' },
        ],
      });

      expect(upsert).toHaveBeenCalledTimes(3);
      expect(
        res.stores.map((s) => ({ name: s.store_name, status: s.status })),
      ).toEqual([
        { name: 'DownStore', status: 'down' },
        { name: 'KSD', status: 'degraded' },
        { name: 'Vivat', status: 'ok' },
      ]);
      expect(res.stores[0].last_error_snippet).toContain('503');
      expect(res.stores[2].last_error_snippet).toBeNull();

      expect(
        classifyStoreStatus({
          storeName: 'ZeroResultsStore',
          checkedAt: new Date().toISOString(),
          queriesRun: 2,
          failedQueries: 0,
          errorRate: 0,
          totalResults: 0,
          avgLatencyMs: 120,
          p95LatencyMs: 150,
          statusCodes: { '200': 2 },
          hasRateLimitOrBan: false,
          healthy: false,
          alertReasons: ['0 results'],
          probes: [],
        }),
      ).toBe('down');
    });
  });

  describe('Real Analytics (/api/admin/analytics)', () => {
    it('builds exact 30-day UTC daily window and 12-month UTC monthly window', () => {
      const fixedNow = new Date('2026-04-15T18:30:00.000Z');

      const daily = buildAnalyticsWindow('daily', fixedNow);
      expect(daily.periods).toHaveLength(30);
      expect(daily.periods[0]).toBe('2026-03-17');
      expect(daily.periods[29]).toBe('2026-04-15');
      expect(daily.windowStart.toISOString()).toBe('2026-03-17T00:00:00.000Z');
      expect(daily.windowEndExclusive.toISOString()).toBe(
        '2026-04-16T00:00:00.000Z',
      );

      const monthly = buildAnalyticsWindow('monthly', fixedNow);
      expect(monthly.periods).toHaveLength(12);
      expect(monthly.periods[0]).toBe('2025-05');
      expect(monthly.periods[11]).toBe('2026-04');
      expect(monthly.windowStart.toISOString()).toBe(
        '2025-05-01T00:00:00.000Z',
      );
      expect(monthly.windowEndExclusive.toISOString()).toBe(
        '2026-05-01T00:00:00.000Z',
      );
    });

    it('zero-fills missing periods and uses distinct full-window totals instead of summing daily counts', async () => {
      const fixedNow = new Date('2026-04-15T12:00:00.000Z');
      const queryRaw = jest
        .fn()
        // Query 1: per-period search rows (same user searched on 2 days -> daily unique sums to 7, but distinct window is 4)
        .mockResolvedValueOnce([
          {
            period: '2026-04-14',
            total_searches: 10,
            successful_searches: 8,
            failed_searches: 2,
            unique_searching_users: 4,
            new_users_who_searched: 2,
          },
          {
            period: '2026-04-15',
            total_searches: 5,
            successful_searches: 4,
            failed_searches: 1,
            unique_searching_users: 3,
            new_users_who_searched: 1,
          },
        ])
        // Query 2: per-period registrations
        .mockResolvedValueOnce([
          { period: '2026-04-14', new_registered_users: 3 },
          { period: '2026-04-15', new_registered_users: 2 },
        ])
        // Query 3: distinct window totals (distinct across entire 30-day window!)
        .mockResolvedValueOnce([
          { unique_searching_users: 4, new_users_who_searched: 4 },
        ]);

      const mockPrisma = { $queryRaw: queryRaw } as unknown as PrismaService;
      const service = new AdminAnalyticsService(mockPrisma);

      const result = await service.getAnalytics('daily', fixedNow);

      expect(result.range).toBe('daily');
      expect(result.series).toHaveLength(30);
      // Zero-filled day
      expect(result.series[0]).toEqual({
        period: '2026-03-17',
        total_searches: 0,
        successful_searches: 0,
        failed_searches: 0,
        unique_searching_users: 0,
        new_registered_users: 0,
        new_users_who_searched: 0,
      });
      // Active days
      expect(result.series[28]).toEqual({
        period: '2026-04-14',
        total_searches: 10,
        successful_searches: 8,
        failed_searches: 2,
        unique_searching_users: 4,
        new_registered_users: 3,
        new_users_who_searched: 2,
      });
      // Full-window totals: distinct unique_searching_users=4 (NOT 4+3=7) and new_users_who_searched=4 (NOT 2+1=3)
      expect(result.totals).toEqual({
        total_searches: 15,
        successful_searches: 12,
        failed_searches: 3,
        unique_searching_users: 4,
        new_registered_users: 5,
        new_users_who_searched: 4,
      });
    });

    it('rejects invalid range values with 400 BadRequestException', () => {
      const service = new AdminAnalyticsService({} as PrismaService);
      expect(service.parseRange(undefined)).toBe('daily');
      expect(service.parseRange('monthly')).toBe('monthly');
      expect(() => service.parseRange('weekly')).toThrow(BadRequestException);
    });
  });

  describe('Feedback Inbox (/api/admin/feedback & PATCH /:id)', () => {
    it('lists paginated newest-first feedback with reviewed filter, structured fallback, and unreviewed_count', async () => {
      const findMany = jest.fn().mockResolvedValue([
        {
          id: 12,
          userId: BigInt(7),
          message: 'Great bot!',
          reviewed: false,
          createdAt: new Date('2026-04-15T09:00:00.000Z'),
          user: { telegramId: BigInt(100200300), username: 'reader_ua' },
          category: null,
        },
        {
          id: 11,
          userId: BigInt(8),
          message: null,
          reviewed: false,
          createdAt: new Date('2026-04-14T15:00:00.000Z'),
          user: { telegramId: BigInt(999888777), username: null },
          category: { key: 'book_not_found', description: 'Book not found' },
        },
      ]);
      const count = jest
        .fn()
        .mockResolvedValueOnce(2) // filtered total
        .mockResolvedValueOnce(5); // global unreviewed count

      const mockPrisma = {
        feedback: { findMany, count },
      } as unknown as PrismaService;

      const service = new AdminFeedbackService(mockPrisma);
      const parsed = service.parseListQuery({
        page: '1',
        limit: '50',
        reviewed: 'false',
      });
      const res = await service.listFeedback(parsed);

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { reviewed: false },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: 0,
          take: 50,
        }),
      );
      expect(res).toEqual({
        items: [
          {
            id: 12,
            user_id: 7,
            telegram_id: '100200300',
            username: 'reader_ua',
            message: 'Great bot!',
            created_at: '2026-04-15T09:00:00.000Z',
            reviewed: false,
          },
          {
            id: 11,
            user_id: 8,
            telegram_id: '999888777',
            username: null,
            message: 'Book not found',
            created_at: '2026-04-14T15:00:00.000Z',
            reviewed: false,
          },
        ],
        page: 1,
        limit: 50,
        total: 2,
        total_pages: 1,
        unreviewed_count: 5,
      });
    });

    it('updates reviewed status and throws 404 when feedback ID does not exist', async () => {
      const findUnique = jest
        .fn()
        .mockResolvedValueOnce({ id: 12 })
        .mockResolvedValueOnce(null);
      const update = jest.fn().mockResolvedValue({
        id: 12,
        userId: BigInt(7),
        message: 'Great bot!',
        reviewed: true,
        createdAt: new Date('2026-04-15T09:00:00.000Z'),
        user: { telegramId: BigInt(100200300), username: 'reader_ua' },
        category: null,
      });

      const mockPrisma = {
        feedback: { findUnique, update },
      } as unknown as PrismaService;
      const service = new AdminFeedbackService(mockPrisma);

      const updated = await service.updateReviewed('12', true);
      expect(updated.reviewed).toBe(true);
      expect(updated.id).toBe(12);

      await expect(service.updateReviewed('999', true)).rejects.toThrow(
        NotFoundException,
      );
      await expect(service.updateReviewed('abc', true)).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.updateReviewed('12', 'yes')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('Rate-Limited Broadcast Sender (/api/admin/broadcast/*)', () => {
    it('computes preview counts for admin_test, multi_query_users, and all_users with dry_run_mode', async () => {
      const mockPrisma = {
        searchLog: {
          groupBy: jest.fn().mockResolvedValue([
            { userId: BigInt(1), _count: { id: 4 } },
            { userId: BigInt(2), _count: { id: 2 } },
          ]),
        },
        user: {
          findMany: jest
            .fn()
            .mockResolvedValueOnce([
              { telegramId: BigInt(111) },
              { telegramId: BigInt(222) },
            ])
            .mockResolvedValueOnce([
              { telegramId: BigInt(111) },
              { telegramId: BigInt(222) },
              { telegramId: BigInt(333) },
            ]),
        },
      } as unknown as PrismaService;

      const mockHttp = { post: jest.fn() } as unknown as HttpService;
      const service = new AdminBroadcastService(
        mockPrisma,
        mockHttp,
        createMockConfig({
          ADMIN_IDS: '9001, 9002',
          BOT_TOKEN: '12345:fake-token',
        }),
      );

      expect(await service.preview('admin_test')).toEqual({
        segment: 'admin_test',
        recipient_count: 2,
        dry_run_mode: false,
      });

      expect(await service.preview('multi_query_users')).toEqual({
        segment: 'multi_query_users',
        recipient_count: 2,
        dry_run_mode: false,
      });

      expect(await service.preview('all_users')).toEqual({
        segment: 'all_users',
        recipient_count: 3,
        dry_run_mode: false,
      });

      const dryService = new AdminBroadcastService(
        mockPrisma,
        mockHttp,
        createMockConfig({ ADMIN_IDS: '9001' }),
      );
      expect(await dryService.preview('admin_test')).toEqual({
        segment: 'admin_test',
        recipient_count: 1,
        dry_run_mode: true,
      });
    });

    it('queues broadcast immediately (202), paces sends, handles 429 retry_after backoff & 403 blocked without crashing', async () => {
      const persistedRows = new Map<string, Record<string, unknown>>();
      const mockPrisma = {
        user: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { telegramId: BigInt(101) },
              { telegramId: BigInt(102) },
              { telegramId: BigInt(103) },
              { telegramId: BigInt(104) },
            ]),
        },
        broadcastJob: {
          create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
            persistedRows.set(String(data.id), { ...data });
            return Promise.resolve(data);
          }),
          update: jest.fn(
            ({
              where,
              data,
            }: {
              where: { id: string };
              data: Record<string, unknown>;
            }) => {
              const existing = persistedRows.get(where.id) ?? {};
              const updated = { ...existing, ...data };
              persistedRows.set(where.id, updated);
              return Promise.resolve(updated);
            },
          ),
          findUnique: jest.fn(({ where }: { where: { id: string } }) =>
            Promise.resolve(persistedRows.get(where.id) ?? null),
          ),
          findMany: jest.fn(() =>
            Promise.resolve(Array.from(persistedRows.values())),
          ),
        },
      } as unknown as PrismaService;

      let retryAttemptFor101 = 0;
      const postMock = jest.fn((_url: string, body: { chat_id: string }) => {
        if (body.chat_id === '101') {
          retryAttemptFor101 += 1;
          if (retryAttemptFor101 === 1) {
            return throwError(() => ({
              response: {
                status: 429,
                data: { parameters: { retry_after: 2 } },
              },
            }));
          }
          return of({ status: 200, data: { ok: true } });
        }
        if (body.chat_id === '102') {
          return throwError(() => ({
            response: {
              status: 403,
              data: { description: 'Forbidden: bot was blocked by the user' },
            },
          }));
        }
        if (body.chat_id === '103') {
          return throwError(() => ({
            response: {
              status: 400,
              data: { description: 'Bad Request: chat not found' },
            },
          }));
        }
        return of({ status: 200, data: { ok: true } });
      });

      const mockHttp = { post: postMock } as unknown as HttpService;
      const service = new AdminBroadcastService(
        mockPrisma,
        mockHttp,
        createMockConfig({ BOT_TOKEN: '12345:valid-token' }),
      );

      const sleepCalls: number[] = [];
      service.configureTimingForTests({
        paceMs: 45,
        sleepFn: (ms: number) => {
          sleepCalls.push(ms);
          return Promise.resolve();
        },
      });

      const accepted = await service.enqueueBroadcast({
        segment: 'all_users',
        message_text: '<b>New books!</b>',
        parse_mode: 'HTML',
      });

      expect(accepted.status).toBe('queued');
      expect(accepted.total).toBe(4);
      expect(accepted.dry_run).toBe(false);
      expect(typeof accepted.job_id).toBe('string');

      await service.waitForJob(accepted.job_id);

      const finalJob = await service.getJob(accepted.job_id);
      expect(finalJob.status).toBe('completed');
      expect(finalJob.total).toBe(4);
      expect(finalJob.sent).toBe(2); // 101 succeeded after 429 retry, 104 succeeded
      expect(finalJob.blocked_by_user).toBe(1); // 102 returned 403
      expect(finalJob.failed).toBe(1); // 103 returned 400
      expect(finalJob.started_at).not.toBeNull();
      expect(finalJob.finished_at).not.toBeNull();
      expect(finalJob.error_message).toBeNull();

      // Verify 429 retry_after (2000ms) backoff occurred
      expect(sleepCalls).toContain(2000);
      // Verify inter-message pacing sleeps occurred for subsequent messages
      expect(
        sleepCalls.filter((ms) => ms > 0 && ms <= 45).length,
      ).toBeGreaterThanOrEqual(1);

      const listed = await service.listJobs();
      expect(listed.jobs).toHaveLength(1);
      expect(listed.jobs[0].job_id).toBe(accepted.job_id);
    });

    it('validates broadcast inputs and returns 404 for unknown job_id', async () => {
      const mockPrisma = {
        broadcastJob: {
          findUnique: jest.fn().mockResolvedValue(null),
        },
      } as unknown as PrismaService;
      const service = new AdminBroadcastService(
        mockPrisma,
        { post: jest.fn() } as unknown as HttpService,
        createMockConfig({}),
      );

      await expect(
        service.enqueueBroadcast({
          segment: 'invalid',
          message_text: 'Hi',
          parse_mode: 'HTML',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.enqueueBroadcast({
          segment: 'all_users',
          message_text: '   ',
          parse_mode: 'HTML',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.enqueueBroadcast({
          segment: 'all_users',
          message_text: 'Hi',
          parse_mode: 'Markdown',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(service.getJob('non-existent-id')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('AdminController wiring', () => {
    it('delegates all 9 endpoints cleanly to underlying services', async () => {
      const healthSummary = {
        checked_at: '2026-04-15T00:00:00.000Z',
        stores: [],
      };
      const analyticsResp = {
        range: 'monthly' as const,
        totals: {
          total_searches: 0,
          successful_searches: 0,
          failed_searches: 0,
          unique_searching_users: 0,
          new_registered_users: 0,
          new_users_who_searched: 0,
        },
        series: [],
      };
      const feedbackResp = {
        items: [],
        page: 1,
        limit: 50,
        total: 0,
        total_pages: 1,
        unreviewed_count: 0,
      };
      const previewResp = {
        segment: 'admin_test' as const,
        recipient_count: 1,
        dry_run_mode: true,
      };
      const sendResp = {
        job_id: 'job-1',
        status: 'queued' as const,
        total: 1,
        dry_run: true,
      };
      const jobResp = {
        job_id: 'job-1',
        segment: 'admin_test' as const,
        message_text: 'Hello',
        parse_mode: 'HTML' as const,
        status: 'completed' as const,
        total: 1,
        sent: 1,
        failed: 0,
        blocked_by_user: 0,
        error_message: null,
        started_at: '2026-04-15T00:00:00.000Z',
        finished_at: '2026-04-15T00:00:01.000Z',
        created_at: '2026-04-15T00:00:00.000Z',
        dry_run: true,
      };

      const controller = new AdminController(
        {
          getAdminHealthSummary: jest.fn().mockResolvedValue(healthSummary),
          runAndGetAdminHealth: jest.fn().mockResolvedValue(healthSummary),
        } as unknown as StoreHealthService,
        {
          parseRange: jest.fn().mockReturnValue('monthly'),
          getAnalytics: jest.fn().mockResolvedValue(analyticsResp),
        } as unknown as AdminAnalyticsService,
        {
          parseListQuery: jest
            .fn()
            .mockReturnValue({ page: 1, limit: 50, reviewed: 'all' }),
          listFeedback: jest.fn().mockResolvedValue(feedbackResp),
          updateReviewed: jest.fn().mockResolvedValue({
            id: 1,
            user_id: 2,
            telegram_id: '123',
            username: null,
            message: 'ok',
            created_at: '2026-04-15T00:00:00.000Z',
            reviewed: true,
          }),
        } as unknown as AdminFeedbackService,
        {
          preview: jest.fn().mockResolvedValue(previewResp),
          enqueueBroadcast: jest.fn().mockResolvedValue(sendResp),
          listJobs: jest.fn().mockResolvedValue({ jobs: [jobResp] }),
          getJob: jest.fn().mockResolvedValue(jobResp),
        } as unknown as AdminBroadcastService,
      );

      expect(await controller.getHealth()).toEqual(healthSummary);
      expect(await controller.runHealthCheck()).toEqual(healthSummary);
      expect(await controller.getAnalytics('monthly')).toEqual(analyticsResp);
      expect(await controller.listFeedback('1', '50', 'all')).toEqual(
        feedbackResp,
      );
      expect(
        (await controller.updateFeedbackReviewed('1', { reviewed: true }))
          .reviewed,
      ).toBe(true);
      expect(
        await controller.previewBroadcast({ segment: 'admin_test' }),
      ).toEqual(previewResp);
      expect(
        await controller.sendBroadcast({
          segment: 'admin_test',
          message_text: 'Hello',
          parse_mode: 'HTML',
        }),
      ).toEqual(sendResp);
      expect(await controller.listBroadcastJobs()).toEqual({ jobs: [jobResp] });
      expect(await controller.getBroadcastJob('job-1')).toEqual(jobResp);
    });
  });
});

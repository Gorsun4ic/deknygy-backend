import {
  GOLDEN_BOOK_QUERIES,
  selectGoldenSubset,
  type GoldenQuery,
} from './constants/golden-queries';
import { StoreHealthService } from './store-health.service';
import { TelegramAlertService } from './telegram-alert.service';

describe('StoreHealthService & golden queries', () => {
  const sampleQueries: GoldenQuery[] = [
    { query: 'Кобзар', category: 'popular_title', note: 't1' },
    { query: '1984', category: 'popular_title', note: 't2' },
    { query: '9786171268715', category: 'isbn', note: 't3' },
  ];

  it('maintains 15-20 golden queries across all 4 categories and rotates balanced subsets', () => {
    expect(GOLDEN_BOOK_QUERIES.length).toBeGreaterThanOrEqual(15);
    expect(GOLDEN_BOOK_QUERIES.length).toBeLessThanOrEqual(20);

    const categories = new Set(GOLDEN_BOOK_QUERIES.map((q) => q.category));
    expect(categories).toEqual(
      new Set(['isbn', 'popular_title', 'author_title', 'transliteration']),
    );

    const subset = selectGoldenSubset(4, 0);
    expect(subset).toHaveLength(4);
    expect(new Set(subset.map((q) => q.category)).size).toBe(4);
  });

  it('marks healthy stores OK and triggers Telegram alerts on 0 results, 403/429, or >30% error rate', async () => {
    const alertSpy = jest.fn().mockResolvedValue(true);
    const telegramAlertMock = {
      sendStoreHealthAlert: alertSpy,
    } as unknown as TelegramAlertService;

    const booksServiceMock = {
      getApiCalls: () => [
        {
          name: 'HealthyStore',
          service: {
            search: jest
              .fn()
              .mockResolvedValue([{ title: 'Book', price: 200 }]),
          },
        },
        {
          name: 'EmptyStore',
          service: {
            search: jest.fn().mockResolvedValue([]),
          },
        },
        {
          name: 'BannedYakaboo',
          service: {
            search: jest
              .fn()
              .mockRejectedValueOnce(
                Object.assign(new Error('HTTP 403 Forbidden'), {
                  response: { status: 403 },
                }),
              )
              .mockResolvedValue([{ title: 'Recovered', price: 150 }]),
          },
        },
        {
          name: 'FlakyStore',
          service: {
            search: jest
              .fn()
              .mockRejectedValueOnce(
                Object.assign(new Error('502 Bad Gateway'), {
                  response: { status: 502 },
                }),
              )
              .mockRejectedValueOnce(
                Object.assign(new Error('502 Bad Gateway'), {
                  response: { status: 502 },
                }),
              )
              .mockResolvedValue([{ title: 'Book', price: 100 }]),
          },
        },
      ],
    };

    const service = new StoreHealthService(
      booksServiceMock as never,
      telegramAlertMock,
    );

    const report = await service.runSmokeTest({
      queries: sampleQueries,
      errorThreshold: 0.3,
      timeoutMs: 2000,
    });

    expect(report.totalStores).toBe(4);
    expect(report.healthyStores).toBe(1);
    expect(report.unhealthyStores).toEqual([
      'EmptyStore',
      'BannedYakaboo',
      'FlakyStore',
    ]);
    expect(report.alertsSent).toBe(3);
    expect(alertSpy).toHaveBeenCalledTimes(3);

    const alertedStores = (
      alertSpy.mock.calls as Array<[{ storeName: string }]>
    ).map((call) => call[0].storeName);
    expect(alertedStores).toEqual([
      'EmptyStore',
      'BannedYakaboo',
      'FlakyStore',
    ]);
    expect(service.getLatestReport()?.runId).toBe(report.runId);
  });

  it('redacts Telegram bot tokens and URL credentials in formatted alert messages', () => {
    const alertService = new TelegramAlertService({} as never);
    const message = alertService.formatAlertMessage({
      storeName: 'Yakaboo',
      timestamp: '2026-12-22T00:00:00.000Z',
      errorRate: 1,
      failedQueries: 5,
      queriesRun: 5,
      totalResults: 0,
      avgLatencyMs: 320,
      statusCodes: { '403': 5 },
      reasons: ['HTTP 403/429 ban or rate-limit detected'],
      errorSnippet:
        'Proxy error http://admin:topsecret@proxy.host:8080 with bot123456:ABCDEF_secretToken',
    });

    expect(message).toContain('Yakaboo');
    expect(message).not.toContain('topsecret');
    expect(message).not.toContain('ABCDEF_secretToken');
  });
});

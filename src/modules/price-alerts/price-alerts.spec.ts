import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminAlertsController } from './admin-alerts.controller';
import { AlertsController } from './alerts.controller';
import {
  PriceAlertsService,
  isMeaningfulPriceDrop,
  selectLowestValidInStockOffer,
} from './price-alerts.service';
import { WatchesController } from './watches.controller';
import { RedisService } from '../redis/redis.service';

interface MockBook {
  id: number;
  title: string;
  isbn: string | null;
  offers: Array<{
    store_name: string;
    price: number;
    currency: string;
    in_stock: boolean;
    url: string;
    updated_at: string;
  }>;
}

interface MockPriceWatch {
  id: string;
  userId: string;
  bookId: number;
  watchType: string;
  initialPrice: number | null;
  lastSeenPrice: number | null;
  targetPrice: number | null;
  currency: string;
  isActive: boolean;
  lastNotifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface MockPriceAlertLog {
  id: string;
  watchId: string;
  userId: string;
  bookId: number;
  alertType: string;
  oldPrice: number | null;
  newPrice: number;
  storeName: string;
  storeUrl: string;
  status: string;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function createInMemoryAlertsTestHarness(
  initialBooks: MockBook[],
  envOverrides?: Record<string, string>,
) {
  const booksById = new Map<number, MockBook>(
    initialBooks.map((b) => [b.id, { ...b, offers: [...b.offers] }]),
  );
  const watches: MockPriceWatch[] = [];
  const alertLogs: MockPriceAlertLog[] = [];
  let watchSeq = 1;
  let alertSeq = 1;

  const prisma = {
    priceWatch: {
      findUnique: jest.fn().mockImplementation(
        ({
          where,
        }: {
          where: {
            id?: string;
            userId_bookId_watchType?: {
              userId: string;
              bookId: number;
              watchType: string;
            };
          };
        }) => {
          if (where.id) {
            return Promise.resolve(
              watches.find((w) => w.id === where.id) ?? null,
            );
          }
          if (where.userId_bookId_watchType) {
            const k = where.userId_bookId_watchType;
            return Promise.resolve(
              watches.find(
                (w) =>
                  w.userId === k.userId &&
                  w.bookId === k.bookId &&
                  w.watchType === k.watchType,
              ) ?? null,
            );
          }
          return Promise.resolve(null);
        },
      ),
      findMany: jest.fn().mockImplementation(
        (args?: {
          where?: { userId?: string; isActive?: boolean };
          include?: { book?: unknown };
        }) => {
          const filtered = watches.filter((w) => {
            if (args?.where?.userId !== undefined && w.userId !== args.where.userId) {
              return false;
            }
            if (
              args?.where?.isActive !== undefined &&
              w.isActive !== args.where.isActive
            ) {
              return false;
            }
            return true;
          });
          return Promise.resolve(
            filtered.map((w) => {
              const book = booksById.get(w.bookId);
              return args?.include?.book
                ? {
                    ...w,
                    book: book
                      ? { id: book.id, title: book.title, isbn: book.isbn }
                      : null,
                  }
                : { ...w };
            }),
          );
        },
      ),
      count: jest.fn().mockImplementation(
        (args?: { where?: { userId?: string; isActive?: boolean } }) => {
          const cnt = watches.filter((w) => {
            if (args?.where?.userId !== undefined && w.userId !== args.where.userId) {
              return false;
            }
            if (
              args?.where?.isActive !== undefined &&
              w.isActive !== args.where.isActive
            ) {
              return false;
            }
            return true;
          }).length;
          return Promise.resolve(cnt);
        },
      ),
      groupBy: jest.fn().mockImplementation(
        (args?: { where?: { isActive?: boolean } }) => {
          const bookIds = new Set(
            watches
              .filter(
                (w) =>
                  args?.where?.isActive === undefined ||
                  w.isActive === args.where.isActive,
              )
              .map((w) => w.bookId),
          );
          return Promise.resolve(Array.from(bookIds).map((bookId) => ({ bookId })));
        },
      ),
      create: jest.fn().mockImplementation(
        ({ data }: { data: Partial<MockPriceWatch> }) => {
          const now = new Date();
          const row: MockPriceWatch = {
            id: `watch-${watchSeq++}`,
            userId: data.userId!,
            bookId: data.bookId!,
            watchType: data.watchType ?? 'price_drop',
            initialPrice: data.initialPrice ?? null,
            lastSeenPrice: data.lastSeenPrice ?? null,
            targetPrice: data.targetPrice ?? null,
            currency: data.currency ?? 'UAH',
            isActive: data.isActive ?? true,
            lastNotifiedAt: data.lastNotifiedAt ?? null,
            createdAt: now,
            updatedAt: now,
          };
          watches.push(row);
          return Promise.resolve({ ...row });
        },
      ),
      update: jest.fn().mockImplementation(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<MockPriceWatch>;
        }) => {
          const found = watches.find((w) => w.id === where.id);
          if (!found) {
            return Promise.reject(new Error(`Watch ${where.id} not found`));
          }
          Object.assign(found, data, { updatedAt: new Date() });
          return Promise.resolve({ ...found });
        },
      ),
      updateMany: jest.fn().mockImplementation(
        ({
          where,
          data,
        }: {
          where: {
            userId?: string;
            bookId?: number;
            watchType?: string;
            isActive?: boolean;
          };
          data: Partial<MockPriceWatch>;
        }) => {
          let count = 0;
          for (const w of watches) {
            if (where.userId !== undefined && w.userId !== where.userId) continue;
            if (where.bookId !== undefined && w.bookId !== where.bookId) continue;
            if (where.watchType !== undefined && w.watchType !== where.watchType)
              continue;
            if (where.isActive !== undefined && w.isActive !== where.isActive)
              continue;
            Object.assign(w, data, { updatedAt: new Date() });
            count += 1;
          }
          return Promise.resolve({ count });
        },
      ),
    },
    priceAlertLog: {
      findUnique: jest.fn().mockImplementation(
        ({ where }: { where: { id: string } }) =>
          Promise.resolve(alertLogs.find((a) => a.id === where.id) ?? null),
      ),
      findMany: jest.fn().mockImplementation(
        (args?: {
          where?: { status?: string };
          include?: { book?: unknown };
          take?: number;
        }) => {
          const filtered = alertLogs
            .filter(
              (a) =>
                args?.where?.status === undefined ||
                a.status === args.where.status,
            )
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
            .slice(0, args?.take ?? alertLogs.length);
          return Promise.resolve(
            filtered.map((a) => {
              const book = booksById.get(a.bookId);
              return args?.include?.book
                ? {
                    ...a,
                    book: book
                      ? { id: book.id, title: book.title, isbn: book.isbn }
                      : null,
                  }
                : { ...a };
            }),
          );
        },
      ),
      count: jest.fn().mockImplementation(
        (args?: {
          where?: { status?: string; updatedAt?: { gte?: Date } };
        }) => {
          const cnt = alertLogs.filter((a) => {
            if (args?.where?.status && a.status !== args.where.status) {
              return false;
            }
            if (
              args?.where?.updatedAt?.gte &&
              a.updatedAt < args.where.updatedAt.gte
            ) {
              return false;
            }
            return true;
          }).length;
          return Promise.resolve(cnt);
        },
      ),
      create: jest.fn().mockImplementation(
        ({ data }: { data: Partial<MockPriceAlertLog> }) => {
          const now = new Date();
          const row: MockPriceAlertLog = {
            id: `alert-${alertSeq++}`,
            watchId: data.watchId!,
            userId: data.userId!,
            bookId: data.bookId!,
            alertType: data.alertType!,
            oldPrice: data.oldPrice ?? null,
            newPrice: data.newPrice!,
            storeName: data.storeName!,
            storeUrl: data.storeUrl!,
            status: data.status ?? 'pending',
            errorMessage: data.errorMessage ?? null,
            createdAt: now,
            updatedAt: now,
          };
          alertLogs.push(row);
          return Promise.resolve({ ...row });
        },
      ),
      update: jest.fn().mockImplementation(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<MockPriceAlertLog>;
        }) => {
          const found = alertLogs.find((a) => a.id === where.id);
          if (!found) {
            return Promise.reject(new Error(`Alert ${where.id} not found`));
          }
          Object.assign(found, data, { updatedAt: new Date() });
          return Promise.resolve({ ...found });
        },
      ),
    },
  };

  const adminCatalogService = {
    getBookDetail: jest.fn().mockImplementation((idRaw: string) => {
      const book = booksById.get(Number(idRaw));
      if (!book) {
        return Promise.reject(new NotFoundException(`Book ${idRaw} not found`));
      }
      return Promise.resolve({
        id: String(book.id),
        title: book.title,
        isbn: book.isbn,
        authors: [],
        updated_at: new Date().toISOString(),
        offers: [...book.offers],
      });
    }),
    refreshBook: jest.fn().mockImplementation((idRaw: string) => {
      const book = booksById.get(Number(idRaw));
      if (!book) {
        return Promise.reject(new NotFoundException(`Book ${idRaw} not found`));
      }
      return Promise.resolve({
        id: String(book.id),
        title: book.title,
        isbn: book.isbn,
        authors: [],
        updated_at: new Date().toISOString(),
        offers: [...book.offers],
        refresh_summary: [],
      });
    }),
  };

  const configMap: Record<string, string> = {
    MAX_TRACKED_BOOKS_PER_USER: '5',
    PRICE_CHECK_DELAY_MS: '0',
    ENABLE_PRICE_ALERTS_CRON: 'true',
    ...(envOverrides ?? {}),
  };

  const configService = {
    get: jest.fn().mockImplementation((key: string) => configMap[key]),
  } as unknown as ConfigService;

  const redisService = new RedisService();

  const service = new PriceAlertsService(
    prisma as never,
    configService,
    adminCatalogService as never,
    redisService,
  );

  return {
    service,
    prisma,
    adminCatalogService,
    redisService,
    booksById,
    watches,
    alertLogs,
  };
}

describe('Price-Drop & Back-in-Stock Alerts API', () => {
  describe('1. Watchlist API (POST/GET/DELETE /api/watches) — Limit Enforcement & Idempotency', () => {
    it('enforces MAX_TRACKED_BOOKS_PER_USER (409 WATCH_LIMIT_REACHED), handles duplicate watches idempotently, and reactivates deleted watches with fresh prices', async () => {
      const books: MockBook[] = [1, 2, 3, 4, 5, 6].map((id) => ({
        id,
        title: `Книга ${id}`,
        isbn: `978617000000${id}`,
        offers: [
          {
            store_name: 'Vivat',
            price: 300 + id * 10,
            currency: 'UAH',
            in_stock: true,
            url: `https://vivat.com.ua/book-${id}`,
            updated_at: '2026-12-30T10:00:00.000Z',
          },
        ],
      }));

      const harness = createInMemoryAlertsTestHarness(books, {
        MAX_TRACKED_BOOKS_PER_USER: '5',
      });

      // Create 5 watches (hitting the cap)
      const firstWatch = await harness.service.createWatch({
        user_id: 'user-100',
        book_id: '1',
      });
      expect(firstWatch.watch_type).toBe('price_drop');
      expect(firstWatch.initial_price).toBe(310);
      expect(firstWatch.last_seen_price).toBe(310);

      for (const bookId of ['2', '3', '4', '5']) {
        await harness.service.createWatch({
          user_id: 'user-100',
          book_id: bookId,
        });
      }

      // Duplicate watch on already-tracked book 1 is idempotent (does NOT fail with 409)
      const dup = await harness.service.createWatch({
        user_id: 'user-100',
        book_id: '1',
        watch_type: 'price_drop',
      });
      expect(dup.watch_id).toBe(firstWatch.watch_id);
      expect(harness.watches).toHaveLength(5);

      // 6th distinct book throws 409 Conflict with { code: 'WATCH_LIMIT_REACHED', limit: 5 }
      try {
        await harness.service.createWatch({
          user_id: 'user-100',
          book_id: '6',
        });
        fail('Expected ConflictException for 6th watch');
      } catch (err) {
        expect(err).toBeInstanceOf(ConflictException);
        expect((err as ConflictException).getResponse()).toEqual({
          code: 'WATCH_LIMIT_REACHED',
          limit: 5,
        });
      }

      // Deleting book 1 frees up a slot
      const delRes = await harness.service.deleteWatch('1', 'user-100');
      expect(delRes).toEqual({ ok: true });

      const listed = await harness.service.listUserWatches('user-100');
      expect(listed).toHaveLength(4);
      expect(listed.some((w) => w.book_id === '1')).toBe(false);

      // Reactivating book 1 refreshes initial_price & last_seen_price to current offer price
      harness.booksById.get(1)!.offers[0].price = 280;
      const reactivated = await harness.service.createWatch({
        user_id: 'user-100',
        book_id: '1',
      });
      expect(reactivated.watch_id).toBe(firstWatch.watch_id);
      expect(reactivated.initial_price).toBe(280);
      expect(reactivated.last_seen_price).toBe(280);
      expect(reactivated.is_active).toBe(true);
    });

    it('defaults watch_type to back_in_stock with null prices when book is currently out of stock', async () => {
      const harness = createInMemoryAlertsTestHarness([
        {
          id: 10,
          title: 'Інтернат',
          isbn: '9789669767905',
          offers: [
            {
              store_name: 'Yakaboo',
              price: 420,
              currency: 'UAH',
              in_stock: false,
              url: 'https://yakaboo.ua/internat',
              updated_at: '2026-12-30T10:00:00.000Z',
            },
          ],
        },
      ]);

      const watch = await harness.service.createWatch({
        user_id: 'user-200',
        book_id: '10',
      });
      expect(watch.watch_type).toBe('back_in_stock');
      expect(watch.initial_price).toBeNull();
      expect(watch.last_seen_price).toBeNull();
    });
  });

  describe('2. Book-Level Deduplication During Scheduled Check Cycle', () => {
    it('refreshes a book only ONCE when multiple users track the same book_id', async () => {
      const harness = createInMemoryAlertsTestHarness([
        {
          id: 42,
          title: '1984',
          isbn: '9786171234567',
          offers: [
            {
              store_name: 'Vivat',
              price: 400,
              currency: 'UAH',
              in_stock: true,
              url: 'https://vivat.com.ua/1984',
              updated_at: '2026-12-30T10:00:00.000Z',
            },
          ],
        },
      ]);

      // 3 distinct users track the same canonical book_id = 42
      await harness.service.createWatch({ user_id: 'u1', book_id: '42' });
      await harness.service.createWatch({ user_id: 'u2', book_id: '42' });
      await harness.service.createWatch({ user_id: 'u3', book_id: '42' });

      // Price drops from 400 -> 340 (-60 UAH, -15%)
      harness.booksById.get(42)!.offers[0].price = 340;

      const run = await harness.service.runPriceCheckCycle({
        delayBetweenBooksMs: 0,
      });

      expect(run.books_checked).toBe(1);
      expect(run.alerts_created).toBe(3);
      // CRITICAL: Only ONE bookstore refresh call for book 42!
      expect(harness.adminCatalogService.refreshBook).toHaveBeenCalledTimes(1);
      expect(harness.adminCatalogService.refreshBook).toHaveBeenCalledWith('42');
    });
  });

  describe('3. Valid Offer Filtering & Drop Threshold Guardrails', () => {
    it('ignores invalid offers (0 UAH, out-of-stock, >= 10000 UAH) and tiny drops (< 10 UAH or < 3%)', async () => {
      // Pure helper checks
      expect(
        selectLowestValidInStockOffer([
          { price: 0, in_stock: true, store_name: 'BadZero', url: 'https://a' },
          { price: 150, in_stock: false, store_name: 'OOS', url: 'https://b' },
          { price: 10000, in_stock: true, store_name: 'Outlier', url: 'https://c' },
          { price: 15000, in_stock: true, store_name: 'Huge', url: 'https://d' },
        ]),
      ).toBeNull();

      // Tiny drops rejected: 5 UAH off 100 (5% but <10 UAH), and 10 UAH off 500 (2% < 3%)
      expect(isMeaningfulPriceDrop(100, 95, null)).toBe(false);
      expect(isMeaningfulPriceDrop(500, 490, null)).toBe(false);
      // Valid drop: 15 UAH off 400 (3.75% >= 3% AND 15 >= 10)
      expect(isMeaningfulPriceDrop(400, 385, null)).toBe(true);
      // Target price overrides tiny-drop threshold when met
      expect(isMeaningfulPriceDrop(500, 495, 495)).toBe(true);

      const harness = createInMemoryAlertsTestHarness([
        {
          id: 7,
          title: 'Державець',
          isbn: '9786171111111',
          offers: [
            {
              store_name: 'Vivat',
              price: 500,
              currency: 'UAH',
              in_stock: true,
              url: 'https://vivat.com.ua/derzhavets',
              updated_at: '2026-12-30T10:00:00.000Z',
            },
          ],
        },
      ]);

      await harness.service.createWatch({ user_id: 'u-filter', book_id: '7' });

      // Refresh returns only invalid offers (0 UAH, out-of-stock 200 UAH, 12000 outlier) + tiny drop (492 UAH = -8 UAH, -1.6%)
      harness.booksById.get(7)!.offers = [
        {
          store_name: 'BrokenStore',
          price: 0,
          currency: 'UAH',
          in_stock: true,
          url: 'https://broken.ua/1',
          updated_at: '2026-12-30T11:00:00.000Z',
        },
        {
          store_name: 'OOSStore',
          price: 200,
          currency: 'UAH',
          in_stock: false,
          url: 'https://oos.ua/1',
          updated_at: '2026-12-30T11:00:00.000Z',
        },
        {
          store_name: 'OutlierStore',
          price: 10000,
          currency: 'UAH',
          in_stock: true,
          url: 'https://outlier.ua/1',
          updated_at: '2026-12-30T11:00:00.000Z',
        },
        {
          store_name: 'Vivat',
          price: 492,
          currency: 'UAH',
          in_stock: true,
          url: 'https://vivat.com.ua/derzhavets',
          updated_at: '2026-12-30T11:00:00.000Z',
        },
      ];

      const run = await harness.service.runPriceCheckCycle({
        delayBetweenBooksMs: 0,
      });
      expect(run.books_checked).toBe(1);
      expect(run.alerts_created).toBe(0);
      expect(harness.alertLogs).toHaveLength(0);
      // lastSeenPrice unchanged
      expect(harness.watches[0].lastSeenPrice).toBe(500);
    });
  });

  describe('4. Valid Price-Drop Trigger, Non-Raising Price Increases, & 24h Cooldown', () => {
    it('creates pending PriceAlertLog, updates last_seen_price + last_notified_at, does not raise last_seen_price on bounce, and enforces 24h cooldown', async () => {
      const harness = createInMemoryAlertsTestHarness([
        {
          id: 21,
          title: 'Intermezzo',
          isbn: '9786170705068',
          offers: [
            {
              store_name: 'Vivat',
              price: 300,
              currency: 'UAH',
              in_stock: true,
              url: 'https://vivat.com.ua/intermezzo',
              updated_at: '2026-12-30T10:00:00.000Z',
            },
          ],
        },
      ]);

      await harness.service.createWatch({ user_id: 'u-drop', book_id: '21' });

      // Temporary price increase 300 -> 350 must NOT raise last_seen_price
      harness.booksById.get(21)!.offers[0].price = 350;
      const t0 = new Date('2026-12-30T12:00:00.000Z');
      const runUp = await harness.service.runPriceCheckCycle({
        now: t0,
        delayBetweenBooksMs: 0,
      });
      expect(runUp.alerts_created).toBe(0);
      expect(harness.watches[0].lastSeenPrice).toBe(300);

      // Valid drop 300 -> 250 (-50 UAH, -16.6%) creates pending alert
      harness.booksById.get(21)!.offers[0].price = 250;
      const t1 = new Date('2026-12-30T14:00:00.000Z');
      const run1 = await harness.service.runPriceCheckCycle({
        now: t1,
        delayBetweenBooksMs: 0,
      });
      expect(run1.alerts_created).toBe(1);
      expect(harness.alertLogs).toHaveLength(1);
      expect(harness.alertLogs[0]).toMatchObject({
        userId: 'u-drop',
        bookId: 21,
        alertType: 'price_drop',
        oldPrice: 300,
        newPrice: 250,
        storeName: 'Vivat',
        storeUrl: 'https://vivat.com.ua/intermezzo',
        status: 'pending',
      });
      expect(harness.watches[0].lastSeenPrice).toBe(250);
      expect(harness.watches[0].lastNotifiedAt?.toISOString()).toBe(
        t1.toISOString(),
      );

      // Further drop 250 -> 200 just 6 hours later is blocked by 24h cooldown
      harness.booksById.get(21)!.offers[0].price = 200;
      const t2 = new Date(t1.getTime() + 6 * 60 * 60 * 1000);
      const run2 = await harness.service.runPriceCheckCycle({
        now: t2,
        delayBetweenBooksMs: 0,
      });
      expect(run2.alerts_created).toBe(0);
      expect(harness.alertLogs).toHaveLength(1);

      // After 25 hours, the 250 -> 200 drop triggers a new alert
      const t3 = new Date(t1.getTime() + 25 * 60 * 60 * 1000);
      const run3 = await harness.service.runPriceCheckCycle({
        now: t3,
        delayBetweenBooksMs: 0,
      });
      expect(run3.alerts_created).toBe(1);
      expect(harness.alertLogs).toHaveLength(2);
      expect(harness.alertLogs[1].oldPrice).toBe(250);
      expect(harness.alertLogs[1].newPrice).toBe(200);
    });
  });

  describe('5. Back-in-Stock Trigger & Single-Fire Deactivation', () => {
    it('creates a pending back_in_stock PriceAlertLog with old_price=null and deactivates the watch (is_active=false)', async () => {
      const harness = createInMemoryAlertsTestHarness([
        {
          id: 55,
          title: 'Тіні забутих предків',
          isbn: '9786175555555',
          offers: [
            {
              store_name: 'Yakaboo',
              price: 260,
              currency: 'UAH',
              in_stock: false,
              url: 'https://yakaboo.ua/tini',
              updated_at: '2026-12-30T10:00:00.000Z',
            },
          ],
        },
      ]);

      const watch = await harness.service.createWatch({
        user_id: 'u-bis',
        book_id: '55',
        watch_type: 'back_in_stock',
      });
      expect(watch.is_active).toBe(true);
      expect(watch.initial_price).toBeNull();

      // Still out of stock -> no alert
      const runOos = await harness.service.runPriceCheckCycle({
        delayBetweenBooksMs: 0,
      });
      expect(runOos.alerts_created).toBe(0);
      expect(harness.watches[0].isActive).toBe(true);

      // Comes back in stock at Megogo for 245 UAH
      harness.booksById.get(55)!.offers.push({
        store_name: 'Megogo',
        price: 245,
        currency: 'UAH',
        in_stock: true,
        url: 'https://megogo.ua/tini',
        updated_at: '2026-12-30T16:00:00.000Z',
      });

      const runInStock = await harness.service.runPriceCheckCycle({
        delayBetweenBooksMs: 0,
      });
      expect(runInStock.alerts_created).toBe(1);
      expect(harness.alertLogs).toHaveLength(1);
      expect(harness.alertLogs[0]).toMatchObject({
        userId: 'u-bis',
        bookId: 55,
        alertType: 'back_in_stock',
        oldPrice: null,
        newPrice: 245,
        storeName: 'Megogo',
        storeUrl: 'https://megogo.ua/tini',
        status: 'pending',
      });
      // Watch fired once and is now deactivated
      expect(harness.watches[0].isActive).toBe(false);
      expect(harness.watches[0].lastNotifiedAt).not.toBeNull();

      // Subsequent run checks 0 books and creates 0 alerts
      const runAgain = await harness.service.runPriceCheckCycle({
        delayBetweenBooksMs: 0,
      });
      expect(runAgain.books_checked).toBe(0);
      expect(runAgain.alerts_created).toBe(0);
    });
  });

  describe('6. Pending Alerts Queue, Blocked-User Auto-Deactivation, & Admin Ops', () => {
    it('returns pending alerts oldest-first and deactivates ALL active watches for a user when PATCH /api/alerts/:id/status sets status="blocked"', async () => {
      const harness = createInMemoryAlertsTestHarness([
        {
          id: 1,
          title: 'Book One',
          isbn: '9781111111111',
          offers: [
            {
              store_name: 'Vivat',
              price: 300,
              currency: 'UAH',
              in_stock: true,
              url: 'https://vivat.com.ua/1',
              updated_at: '2026-12-30T10:00:00.000Z',
            },
          ],
        },
        {
          id: 2,
          title: 'Book Two',
          isbn: '9782222222222',
          offers: [
            {
              store_name: 'Vivat',
              price: 400,
              currency: 'UAH',
              in_stock: true,
              url: 'https://vivat.com.ua/2',
              updated_at: '2026-12-30T10:00:00.000Z',
            },
          ],
        },
      ]);

      await harness.service.createWatch({ user_id: 'u-block', book_id: '1' });
      await harness.service.createWatch({ user_id: 'u-block', book_id: '2' });
      await harness.service.createWatch({ user_id: 'u-other', book_id: '1' });

      // Trigger drop on book 1
      harness.booksById.get(1)!.offers[0].price = 240;
      await harness.service.runPriceCheckCycle({ delayBetweenBooksMs: 0 });

      const pending = await harness.service.getPendingAlerts('50');
      expect(pending).toHaveLength(2);
      expect(pending[0].title).toBe('Book One');
      expect(pending[0].isbn).toBe('9781111111111');

      const blockedAlert = pending.find((a) => a.user_id === 'u-block')!;
      const otherAlert = pending.find((a) => a.user_id === 'u-other')!;

      // Mark u-block alert as blocked -> ALL active watches for u-block (books 1 & 2) must be deactivated
      const blockedRes = await harness.service.updateAlertStatus(
        blockedAlert.id,
        {
          status: 'blocked',
          error_message: 'Forbidden: bot was blocked by the user',
        },
      );
      expect(blockedRes.status).toBe('blocked');
      expect(blockedRes.deactivated_watches_count).toBe(2);

      // u-block now has 0 active watches, while u-other's watch stays active
      expect(await harness.service.listUserWatches('u-block')).toHaveLength(0);
      expect(await harness.service.listUserWatches('u-other')).toHaveLength(1);

      // Mark u-other alert as sent
      const sentRes = await harness.service.updateAlertStatus(otherAlert.id, {
        status: 'sent',
      });
      expect(sentRes.status).toBe('sent');
      expect(await harness.service.getPendingAlerts()).toHaveLength(0);

      // Admin stats reflect exact counts + last run status
      const stats = await harness.service.getAdminStats();
      expect(stats.active_watches_count).toBe(1);
      expect(stats.unique_tracked_books_count).toBe(1);
      expect(stats.pending_alerts_count).toBe(0);
      expect(stats.alerts_sent_24h).toBe(1);
      expect(stats.blocked_during_alerts_24h).toBe(1);
      expect(stats.last_run_status).toBe('ok');
      expect(stats.last_run_at).not.toBeNull();
    });

    it('validates bad inputs and routes all Watch, Alert, and AdminAlert controllers cleanly', async () => {
      const harness = createInMemoryAlertsTestHarness([]);
      await expect(
        harness.service.createWatch({ user_id: '', book_id: '1' }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        harness.service.createWatch({ user_id: 'u1', book_id: 'abc' }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        harness.service.updateAlertStatus('alert-1', { status: 'invalid' }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        harness.service.getPendingAlerts('999'),
      ).rejects.toThrow(BadRequestException);

      const serviceMock = {
        createWatch: jest.fn().mockResolvedValue({ watch_id: 'w1' }),
        listUserWatches: jest.fn().mockResolvedValue([]),
        deleteWatch: jest.fn().mockResolvedValue({ ok: true }),
        deactivateAllUserWatches: jest
          .fn()
          .mockResolvedValue({ ok: true, deactivated_count: 2 }),
        getPendingAlerts: jest.fn().mockResolvedValue([]),
        updateAlertStatus: jest.fn().mockResolvedValue({ id: 'a1', status: 'sent' }),
        getAdminStats: jest.fn().mockResolvedValue({ active_watches_count: 0 }),
        runPriceCheckCycle: jest
          .fn()
          .mockResolvedValue({ books_checked: 1, alerts_created: 0, duration_ms: 5 }),
      };

      const watchesCtrl = new WatchesController(serviceMock as never);
      const alertsCtrl = new AlertsController(serviceMock as never);
      const adminAlertsCtrl = new AdminAlertsController(serviceMock as never);

      await watchesCtrl.createWatch({ user_id: 'u1', book_id: '1' });
      await watchesCtrl.listUserWatches('u1');
      await watchesCtrl.deleteWatch('1', 'u1', 'price_drop');
      await watchesCtrl.deactivateAllUserWatches('u1');
      await alertsCtrl.getPendingAlerts('25');
      await alertsCtrl.updateAlertStatus('a1', { status: 'sent' });
      await adminAlertsCtrl.getAlertStats();
      await adminAlertsCtrl.runNow();

      expect(serviceMock.createWatch).toHaveBeenCalledTimes(1);
      expect(serviceMock.listUserWatches).toHaveBeenCalledWith('u1');
      expect(serviceMock.deleteWatch).toHaveBeenCalledWith('1', 'u1', 'price_drop');
      expect(serviceMock.deactivateAllUserWatches).toHaveBeenCalledWith('u1');
      expect(serviceMock.getPendingAlerts).toHaveBeenCalledWith('25');
      expect(serviceMock.updateAlertStatus).toHaveBeenCalledWith('a1', {
        status: 'sent',
      });
      expect(serviceMock.getAdminStats).toHaveBeenCalledTimes(1);
      expect(serviceMock.runPriceCheckCycle).toHaveBeenCalledTimes(1);
    });
  });
});

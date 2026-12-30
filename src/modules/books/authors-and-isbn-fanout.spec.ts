import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BooksService } from './books.service';
import { BooksRepository } from './books.repository';
import { AuthorCatalogService } from './catalog/author-catalog.service';
import { CatalogCacheService } from './catalog/catalog-cache.service';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { AdminCatalogService } from '../admin/services/admin-catalog.service';
import { runAuthorBackfill } from '../../scripts/backfill-authors';
import { type IBookInfo } from '../common/interfaces/api/book.info';

interface InMemoryBookRow {
  id: number;
  title: string;
  normalizedTitle: string | null;
  phoneticTitle: string | null;
  author: string | null;
  phoneticAuthor: string | null;
  isbn: string | null;
  link: string;
}

interface InMemoryAuthorRow {
  id: number;
  canonicalName: string;
  normalizedName: string;
  phoneticKey: string;
  createdAt: Date;
  updatedAt: Date;
}

interface InMemoryAliasRow {
  id: number;
  authorId: number;
  alias: string;
  normalizedName: string;
  phoneticKey: string;
}

interface InMemoryBookAuthorRow {
  bookId: number;
  authorId: number;
}

function createInMemoryAuthorDb(initialBooks: InMemoryBookRow[]) {
  const books = initialBooks.map((b) => ({ ...b }));
  const authors: InMemoryAuthorRow[] = [];
  const aliases: InMemoryAliasRow[] = [];
  const bookAuthors: InMemoryBookAuthorRow[] = [];
  let nextAuthorId = 1;
  let nextAliasId = 1;
  let nextBookId = books.reduce((max, b) => Math.max(max, b.id), 0) + 1;

  const prisma = {
    store: {
      upsert: jest
        .fn()
        .mockImplementation(({ where }: { where: { title: string } }) =>
          Promise.resolve({ id: 1, title: where.title }),
        ),
    },
    format: {
      upsert: jest
        .fn()
        .mockImplementation(({ where }: { where: { title: string } }) =>
          Promise.resolve({ id: 1, title: where.title }),
        ),
    },
    bookPrice: {
      create: jest.fn().mockResolvedValue({ id: 1 }),
    },
    book: {
      findMany: jest
        .fn()
        .mockImplementation(
          (args: { take?: number; skip?: number; cursor?: { id: number } }) => {
            const sorted = [...books].sort((a, b) => a.id - b.id);
            let startIdx = 0;
            if (args?.cursor?.id !== undefined) {
              const idx = sorted.findIndex((b) => b.id === args.cursor?.id);
              startIdx = idx >= 0 ? idx + (args.skip ?? 0) : sorted.length;
            }
            const take = args?.take ?? sorted.length;
            return Promise.resolve(sorted.slice(startIdx, startIdx + take));
          },
        ),
      update: jest
        .fn()
        .mockImplementation(
          ({
            where,
            data,
          }: {
            where: { id: number };
            data: Partial<InMemoryBookRow>;
          }) => {
            const found = books.find((b) => b.id === where.id);
            if (!found) {
              return Promise.reject(new Error(`Book ${where.id} not found`));
            }
            Object.assign(found, data);
            return Promise.resolve(found);
          },
        ),
      upsert: jest
        .fn()
        .mockImplementation(
          ({
            where,
            create,
            update,
          }: {
            where: { link: string };
            create: Partial<InMemoryBookRow> & { title: string; link: string };
            update: Partial<InMemoryBookRow>;
          }) => {
            let found = books.find((b) => b.link === where.link);
            if (found) {
              Object.assign(found, update);
              return Promise.resolve(found);
            }
            found = {
              id: nextBookId++,
              title: create.title,
              normalizedTitle: create.normalizedTitle ?? null,
              phoneticTitle: create.phoneticTitle ?? null,
              author: create.author ?? null,
              phoneticAuthor: create.phoneticAuthor ?? null,
              isbn: create.isbn ?? null,
              link: create.link,
            };
            books.push(found);
            return Promise.resolve(found);
          },
        ),
    },
    author: {
      findFirst: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { normalizedName: string } }) =>
            Promise.resolve(
              authors.find((a) => a.normalizedName === where.normalizedName) ??
                null,
            ),
        ),
      findUnique: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { canonicalName?: string; id?: number } }) =>
            Promise.resolve(
              authors.find(
                (a) =>
                  (where.canonicalName !== undefined &&
                    a.canonicalName === where.canonicalName) ||
                  (where.id !== undefined && a.id === where.id),
              ) ?? null,
            ),
        ),
      create: jest.fn().mockImplementation(
        ({
          data,
        }: {
          data: {
            canonicalName: string;
            normalizedName: string;
            phoneticKey: string;
          };
        }) => {
          const now = new Date();
          const row: InMemoryAuthorRow = {
            id: nextAuthorId++,
            canonicalName: data.canonicalName,
            normalizedName: data.normalizedName,
            phoneticKey: data.phoneticKey,
            createdAt: now,
            updatedAt: now,
          };
          authors.push(row);
          return Promise.resolve(row);
        },
      ),
      upsert: jest.fn().mockImplementation(
        ({
          where,
          update,
          create,
        }: {
          where: { canonicalName: string };
          update: { normalizedName: string; phoneticKey: string };
          create: {
            canonicalName: string;
            normalizedName: string;
            phoneticKey: string;
          };
        }) => {
          const existing = authors.find(
            (a) => a.canonicalName === where.canonicalName,
          );
          if (existing) {
            existing.normalizedName = update.normalizedName;
            existing.phoneticKey = update.phoneticKey;
            existing.updatedAt = new Date();
            return Promise.resolve(existing);
          }
          const now = new Date();
          const row: InMemoryAuthorRow = {
            id: nextAuthorId++,
            canonicalName: create.canonicalName,
            normalizedName: create.normalizedName,
            phoneticKey: create.phoneticKey,
            createdAt: now,
            updatedAt: now,
          };
          authors.push(row);
          return Promise.resolve(row);
        },
      ),
      findMany: jest
        .fn()
        .mockImplementation(
          ({ where }: { where?: { id?: { in?: number[] } } }) => {
            const ids = where?.id?.in;
            const matching = ids
              ? authors.filter((a) => ids.includes(a.id))
              : [...authors];
            return Promise.resolve(
              matching.map((a) => ({
                ...a,
                aliases: aliases.filter((al) => al.authorId === a.id),
                _count: {
                  bookAuthors: bookAuthors.filter((ba) => ba.authorId === a.id)
                    .length,
                },
              })),
            );
          },
        ),
    },
    authorAlias: {
      findFirst: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { normalizedName: string } }) =>
            Promise.resolve(
              aliases.find(
                (al) => al.normalizedName === where.normalizedName,
              ) ?? null,
            ),
        ),
      findUnique: jest.fn().mockImplementation(
        ({
          where,
        }: {
          where: {
            authorId_normalizedName: {
              authorId: number;
              normalizedName: string;
            };
          };
        }) =>
          Promise.resolve(
            aliases.find(
              (al) =>
                al.authorId === where.authorId_normalizedName.authorId &&
                al.normalizedName ===
                  where.authorId_normalizedName.normalizedName,
            ) ?? null,
          ),
      ),
      create: jest.fn().mockImplementation(
        ({
          data,
        }: {
          data: {
            authorId: number;
            alias: string;
            normalizedName: string;
            phoneticKey: string;
          };
        }) => {
          const row: InMemoryAliasRow = {
            id: nextAliasId++,
            ...data,
          };
          aliases.push(row);
          return Promise.resolve(row);
        },
      ),
      upsert: jest.fn().mockImplementation(
        ({
          where,
          update,
          create,
        }: {
          where: {
            authorId_normalizedName: {
              authorId: number;
              normalizedName: string;
            };
          };
          update: { alias: string; phoneticKey: string };
          create: {
            authorId: number;
            alias: string;
            normalizedName: string;
            phoneticKey: string;
          };
        }) => {
          const existing = aliases.find(
            (al) =>
              al.authorId === where.authorId_normalizedName.authorId &&
              al.normalizedName ===
                where.authorId_normalizedName.normalizedName,
          );
          if (existing) {
            existing.alias = update.alias;
            existing.phoneticKey = update.phoneticKey;
            return Promise.resolve(existing);
          }
          const row: InMemoryAliasRow = {
            id: nextAliasId++,
            ...create,
          };
          aliases.push(row);
          return Promise.resolve(row);
        },
      ),
    },
    bookAuthor: {
      findUnique: jest
        .fn()
        .mockImplementation(
          ({
            where,
          }: {
            where: { bookId_authorId: { bookId: number; authorId: number } };
          }) =>
            Promise.resolve(
              bookAuthors.find(
                (ba) =>
                  ba.bookId === where.bookId_authorId.bookId &&
                  ba.authorId === where.bookId_authorId.authorId,
              ) ?? null,
            ),
        ),
      create: jest
        .fn()
        .mockImplementation(
          ({ data }: { data: { bookId: number; authorId: number } }) => {
            bookAuthors.push({ ...data });
            return Promise.resolve(data);
          },
        ),
      upsert: jest
        .fn()
        .mockImplementation(
          ({
            where,
            create,
          }: {
            where: { bookId_authorId: { bookId: number; authorId: number } };
            create: { bookId: number; authorId: number };
          }) => {
            const existing = bookAuthors.find(
              (ba) =>
                ba.bookId === where.bookId_authorId.bookId &&
                ba.authorId === where.bookId_authorId.authorId,
            );
            if (existing) return Promise.resolve(existing);
            bookAuthors.push({ ...create });
            return Promise.resolve(create);
          },
        ),
    },
    $queryRaw: jest
      .fn()
      .mockImplementation(
        (sqlObj: { strings: string[]; values: unknown[] }) => {
          const sql = sqlObj.strings.join(' ');
          const values = sqlObj.values;

          // Simulate PostgreSQL filtering on Author + AuthorAlias using normalizedName LIKE
          const likeNorm = values.find(
            (v): v is string =>
              typeof v === 'string' && v.startsWith('%') && v.endsWith('%'),
          );
          let matchedAuthors = [...authors];
          if (likeNorm) {
            const needle = likeNorm
              .slice(1, -1)
              .replace(/\\([%_\\])/g, '$1')
              .toLowerCase();
            matchedAuthors = authors.filter((a) => {
              if (
                a.canonicalName.toLowerCase().includes(needle) ||
                a.normalizedName.includes(needle)
              ) {
                return true;
              }
              return aliases.some(
                (al) =>
                  al.authorId === a.id &&
                  (al.alias.toLowerCase().includes(needle) ||
                    al.normalizedName.includes(needle)),
              );
            });
          }

          if (sql.includes('COUNT(*)::bigint AS total')) {
            return Promise.resolve([{ total: BigInt(matchedAuthors.length) }]);
          }

          const sorted = matchedAuthors.sort((a, b) => {
            const countA = bookAuthors.filter(
              (ba) => ba.authorId === a.id,
            ).length;
            const countB = bookAuthors.filter(
              (ba) => ba.authorId === b.id,
            ).length;
            if (countB !== countA) return countB - countA;
            return a.normalizedName.localeCompare(b.normalizedName);
          });

          return Promise.resolve(sorted.map((a) => ({ id: a.id })));
        },
      ),
  };

  return { prisma, books, authors, aliases, bookAuthors };
}

function createBooksServiceForIsbnTests(overrides?: {
  localDbBooksByIsbn?: Array<Record<string, unknown>>;
  localDbBooksByTitle?: Array<Record<string, unknown>>;
  storeMocks?: Record<string, jest.Mock>;
  yakabooByIsbn?: jest.Mock;
}) {
  const emptySearch = () => jest.fn().mockResolvedValue([]);
  const stores = overrides?.storeMocks ?? {};
  const yakabooSearch = stores.Yakaboo ?? emptySearch();
  const yakabooByIsbn = overrides?.yakabooByIsbn ?? emptySearch();

  const prismaMock = {
    book: {
      findMany: jest
        .fn()
        .mockImplementation((args?: { where?: { isbn?: string } }) => {
          if (args?.where?.isbn) {
            return Promise.resolve(overrides?.localDbBooksByIsbn ?? []);
          }
          return Promise.resolve(overrides?.localDbBooksByTitle ?? []);
        }),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };

  const redisService = {
    checkRateLimit: jest.fn().mockResolvedValue(true),
    getRemainingRequests: jest.fn().mockResolvedValue(19),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
  };

  const logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;

  const booksRepository = {
    getOrCreateQueryId: jest.fn().mockResolvedValue(101),
    saveBooks: jest.fn().mockResolvedValue([]),
    findBookIdsByLinks: jest.fn().mockResolvedValue(new Map()),
  };

  const searchLogService = {
    logSearch: jest.fn().mockResolvedValue(undefined),
    logUnsuccessfulSearch: jest.fn().mockResolvedValue(undefined),
  };

  const cacheLogService = {
    logCacheHit: jest.fn().mockResolvedValue(undefined),
  };

  const circuitBreaker = new StoreCircuitBreakerService();
  const catalogCache = new CatalogCacheService(
    prismaMock as never,
    redisService as never,
  );

  const booksService = new BooksService(
    { search: yakabooSearch, searchByIsbn: yakabooByIsbn } as never,
    { search: stores.Nashformat ?? emptySearch() } as never,
    { search: stores.Apriori ?? emptySearch() } as never,
    { search: stores.Vivat ?? emptySearch() } as never,
    { search: stores['Stary Lev'] ?? emptySearch() } as never,
    { search: stores.Megogo ?? emptySearch() } as never,
    { search: stores.Laboratory ?? emptySearch() } as never,
    { search: stores.KSD ?? emptySearch() } as never,
    { search: stores.ReadEat ?? emptySearch() } as never,
    { search: stores.BookYe ?? emptySearch() } as never,
    { search: stores.Knygoland ?? emptySearch() } as never,
    { search: stores.Ridnamova ?? emptySearch() } as never,
    { search: stores.Arthuss ?? emptySearch() } as never,
    logger,
    redisService as never,
    booksRepository as never,
    searchLogService as never,
    cacheLogService as never,
    circuitBreaker,
    catalogCache,
  );

  return {
    booksService,
    booksRepository,
    searchLogService,
    redisService,
    yakabooSearch,
    yakabooByIsbn,
  };
}

function flattenGroupedOffers(
  grouped: Array<Record<string, { books: Record<1 | 2 | 3, IBookInfo[]> }>>,
): IBookInfo[] {
  const offers: IBookInfo[] = [];
  for (const group of grouped) {
    for (const data of Object.values(group)) {
      for (const fmt of [1, 2, 3] as const) {
        offers.push(...(data.books[fmt] || []));
      }
    }
  }
  return offers;
}

describe('Authors Catalog, Idempotent Backfill & ISBN Multi-Store Fan-Out', () => {
  describe('1. Author Harvesting, Linking & Partial Cyrillic / Alias Search', () => {
    it('harvests Author + AuthorAlias + BookAuthor when saving a book and finds it by partial Cyrillic name or alias with accurate books_count', async () => {
      const db = createInMemoryAuthorDb([]);
      const logger = {
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      } as unknown as Logger;

      const authorCatalog = new AuthorCatalogService(db.prisma as never);
      const booksRepo = new BooksRepository(
        db.prisma as never,
        logger,
        authorCatalog,
      );

      await booksRepo.saveBooks([
        {
          title: 'Інтермецо',
          author: 'Михайло Коцюбинський',
          price: 240,
          link: 'https://vivat.com.ua/product/intermezzo',
          store: 'Vivat',
          available: true,
          format: 1,
          isbn: '9786176791454',
        },
        {
          title: 'Тіні забутих предків',
          author: 'михайло коцюбинський', // different casing -> must link to SAME Author, no duplicate!
          price: 280,
          link: 'https://ksd.ua/product/tini',
          store: 'KSD',
          available: true,
          format: 1,
          isbn: null,
        },
      ]);

      expect(db.authors).toHaveLength(1);
      expect(db.authors[0].canonicalName).toBe('Михайло Коцюбинський');
      expect(db.bookAuthors).toHaveLength(2);
      expect(
        db.aliases.some((al) => al.normalizedName === 'коцюбинський'),
      ).toBe(true);
      expect(
        db.aliases.some((al) => al.normalizedName === 'коцюбинський михайло'),
      ).toBe(true);

      const adminCatalog = new AdminCatalogService(
        db.prisma as never,
        new ConfigService({}),
      );

      // Search by partial uppercase Cyrillic surname (verifies normalizedName LIKE fallback)
      const byPartial = await adminCatalog.listAuthorsDirectory(
        adminCatalog.parseAuthorDirectoryQuery({ q: 'КОЦЮБ' }),
      );
      expect(byPartial.total).toBe(1);
      expect(byPartial.items).toHaveLength(1);
      expect(byPartial.items[0].name).toBe('Михайло Коцюбинський');
      expect(byPartial.items[0].books_count).toBe(2);

      // Search by reversed alias ("Коцюбинський Михайло")
      const byAlias = await adminCatalog.searchCatalog(
        adminCatalog.parseSearchQuery({
          q: 'Коцюбинський Михайло',
          type: 'authors',
        }),
      );
      expect(byAlias.authors.total).toBe(1);
      expect(byAlias.authors.items[0].books_count).toBe(2);

      // Ensure SQL includes locale-safe normalizedName LIKE clause
      const rawCalls = db.prisma.$queryRaw.mock.calls as Array<
        [{ strings: string[]; values: unknown[] }]
      >;
      const querySql = rawCalls[0][0].strings.join(' ');
      expect(querySql).toContain('a."normalizedName" LIKE');
      expect(querySql).toContain('aa."normalizedName" LIKE');
    });
  });

  describe('2. Idempotent Author Backfill', () => {
    it('populates Author, AuthorAlias, and BookAuthor links on first run and creates ZERO duplicates on second run', async () => {
      const db = createInMemoryAuthorDb([
        {
          id: 1,
          title: 'Кобзар',
          normalizedTitle: null,
          phoneticTitle: null,
          author: 'Тарас Шевченко',
          phoneticAuthor: null,
          isbn: '978-617-679-145-4',
          link: 'https://vivat.com.ua/kobzar',
        },
        {
          id: 2,
          title: 'Гайдамаки',
          normalizedTitle: null,
          phoneticTitle: null,
          author: 'тарас шевченко', // casing variant -> must reuse author #1
          phoneticAuthor: null,
          isbn: null,
          link: 'https://ksd.ua/haidamaky',
        },
        {
          id: 3,
          title: 'Збірка',
          normalizedTitle: null,
          phoneticTitle: null,
          author: 'Тарас Шевченко, Леся Українка', // multi-author -> links both
          phoneticAuthor: null,
          isbn: null,
          link: 'https://book-ye.com.ua/zbirka',
        },
        {
          id: 4,
          title: 'Книга без автора',
          normalizedTitle: null,
          phoneticTitle: null,
          author: null,
          phoneticAuthor: null,
          isbn: null,
          link: 'https://readeat.com/no-author',
        },
      ]);

      const logs: string[] = [];
      const firstRun = await runAuthorBackfill(db.prisma, {
        batchSize: 2,
        logger: (m) => logs.push(m),
      });

      expect(firstRun.books_scanned).toBe(4);
      expect(firstRun.authors_created).toBe(2); // Тарас Шевченко + Леся Українка
      expect(firstRun.links_created).toBe(4); // book 1->1, book 2->1, book 3->1, book 3->2
      expect(firstRun.aliases_created).toBeGreaterThanOrEqual(4);
      expect(db.authors).toHaveLength(2);
      expect(db.bookAuthors).toHaveLength(4);

      const snapshotAuthorCount = db.authors.length;
      const snapshotAliasCount = db.aliases.length;
      const snapshotLinkCount = db.bookAuthors.length;

      // Second run must be 100% idempotent
      const secondRun = await runAuthorBackfill(db.prisma, {
        batchSize: 2,
        logger: (m) => logs.push(m),
      });

      expect(secondRun.books_scanned).toBe(4);
      expect(secondRun.books_updated).toBe(0);
      expect(secondRun.authors_created).toBe(0);
      expect(secondRun.aliases_created).toBe(0);
      expect(secondRun.links_created).toBe(0);
      expect(db.authors).toHaveLength(snapshotAuthorCount);
      expect(db.aliases).toHaveLength(snapshotAliasCount);
      expect(db.bookAuthors).toHaveLength(snapshotLinkCount);
    });
  });

  describe('3. ISBN Multi-Store Fan-Out Without Calling Yakaboo on Local Hit', () => {
    it('returns offers from a store matching by ISBN AND a store matching only by resolved title + author, without calling Yakaboo', async () => {
      const now = new Date();
      const targetIsbn = '9786176791454';

      // KSD matches ONLY when searched by ISBN (returns [] for title)
      const ksdSearch = jest.fn().mockImplementation((q: string) => {
        if (q === targetIsbn) {
          return Promise.resolve([
            {
              title: 'Державець',
              author: 'Нікколо Макіавеллі',
              price: 310,
              link: 'https://ksd.ua/product/derzhavets',
              store: 'KSD',
              available: true,
              format: 1,
              isbn: targetIsbn,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      // BookYe does NOT support ISBN search (returns [] for ISBN), matches ONLY by resolved title!
      const bookYeSearch = jest.fn().mockImplementation((q: string) => {
        if (q === targetIsbn) {
          return Promise.resolve([]);
        }
        if (q === 'Державець') {
          return Promise.resolve([
            {
              title: 'Державець',
              author: 'Нікколо Макіавеллі',
              price: 295,
              link: 'https://book-ye.com.ua/product/derzhavets',
              store: 'BookYe',
              available: true,
              format: 1,
              isbn: null, // store did not return ISBN -> pipeline must attach known ISBN on save!
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const { booksService, booksRepository, yakabooSearch, yakabooByIsbn } =
        createBooksServiceForIsbnTests({
          localDbBooksByIsbn: [
            {
              id: 77,
              title: 'Державець',
              author: 'Нікколо Макіавеллі',
              isbn: targetIsbn,
              publisher: 'Фоліо',
              link: 'https://vivat.com.ua/product/derzhavets/',
              available: true,
              updatedAt: now,
              store: { title: 'Vivat' },
              format: { title: 'Physical' },
              prices: [{ price: 320, recordedAt: now }],
            },
          ],
          storeMocks: {
            KSD: ksdSearch,
            BookYe: bookYeSearch,
          },
        });

      const grouped = await booksService.searchBook(
        BigInt(12345),
        '978-617-679-145-4',
      );
      const offers = flattenGroupedOffers(grouped);
      const offerStores = offers.map((o) => o.store).sort();

      // Must include local cached Vivat + ISBN-matched KSD + title-fallback BookYe
      expect(offerStores).toEqual(['BookYe', 'KSD', 'Vivat']);

      // BookYe was queried by ISBN first, got [], then automatically fell back to resolved title
      expect(bookYeSearch).toHaveBeenCalledWith(targetIsbn);
      expect(bookYeSearch).toHaveBeenCalledWith('Державець');

      // Yakaboo MUST NOT be called when ISBN is already known in local DB
      expect(yakabooByIsbn).not.toHaveBeenCalled();
      expect(yakabooSearch).not.toHaveBeenCalled();

      // Newly discovered live offers (including title-matched BookYe) must have ISBN attached when persisted
      expect(booksRepository.saveBooks).toHaveBeenCalledTimes(1);
      const saveCalls = booksRepository.saveBooks.mock.calls as Array<
        [IBookInfo[]]
      >;
      const savedLive = saveCalls[0][0];
      const savedBookYe = savedLive.find((b) => b.store === 'BookYe');
      expect(savedBookYe).toBeDefined();
      expect(savedBookYe?.isbn).toBe(targetIsbn);
    });
  });

  describe('4. Deduplication of Duplicate ISBN & Title Offers per Store', () => {
    it('deduplicates offers returned by both ISBN cache/search and title search for the same store, prioritizing exact ISBN match', async () => {
      const now = new Date();
      const targetIsbn = '9786176791454';

      const vivatSearch = jest.fn().mockResolvedValue([]);
      const ksdSearch = jest.fn().mockImplementation((q: string) => {
        if (q === targetIsbn) {
          return Promise.resolve([
            {
              title: 'Державець',
              author: 'Нікколо Макіавеллі',
              price: 305,
              link: 'https://ksd.ua/product/derzhavets/',
              store: 'KSD',
              available: true,
              format: 1,
              isbn: targetIsbn,
            },
            // Same store, same canonical URL (trailing slash + tracking param) without ISBN
            {
              title: 'Державець (акція)',
              author: 'Нікколо Макіавеллі',
              price: 350,
              link: 'https://ksd.ua/product/derzhavets?utm_source=search',
              store: 'KSD',
              available: true,
              format: 1,
              isbn: null,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const { booksService, yakabooByIsbn, yakabooSearch } =
        createBooksServiceForIsbnTests({
          // Local DB has Vivat exact ISBN match
          localDbBooksByIsbn: [
            {
              id: 77,
              title: 'Державець',
              author: 'Нікколо Макіавеллі',
              isbn: targetIsbn,
              publisher: 'Фоліо',
              link: 'https://vivat.com.ua/product/derzhavets/',
              available: true,
              updatedAt: now,
              store: { title: 'Vivat' },
              format: { title: 'Physical' },
              prices: [{ price: 320, recordedAt: now }],
            },
          ],
          // Fresh title cache ALSO returns Vivat with UTM param and no ISBN (duplicate offer!)
          localDbBooksByTitle: [
            {
              id: 78,
              title: 'Державець',
              author: 'Нікколо Макіавеллі',
              isbn: null,
              publisher: 'Фоліо',
              link: 'https://vivat.com.ua/product/derzhavets?utm_source=catalog',
              available: true,
              updatedAt: now,
              store: { title: 'Vivat' },
              format: { title: 'Physical' },
              prices: [{ price: 399, recordedAt: now }],
            },
          ],
          storeMocks: {
            Vivat: vivatSearch,
            KSD: ksdSearch,
          },
        });

      const grouped = await booksService.searchBook(
        BigInt(12345),
        '9786176791454',
      );
      const offers = flattenGroupedOffers(grouped);

      const vivatOffers = offers.filter((o) => o.store === 'Vivat');
      const ksdOffers = offers.filter((o) => o.store === 'KSD');

      expect(vivatOffers).toHaveLength(1);
      // Exact ISBN match (320) wins over non-ISBN title cache duplicate (399)
      expect(vivatOffers[0].price).toBe(320);
      expect(vivatOffers[0].isbn).toBe(targetIsbn);

      expect(ksdOffers).toHaveLength(1);
      // Exact ISBN match (305) wins over non-ISBN duplicate (350)
      expect(ksdOffers[0].price).toBe(305);
      expect(ksdOffers[0].isbn).toBe(targetIsbn);

      expect(yakabooByIsbn).not.toHaveBeenCalled();
      expect(yakabooSearch).not.toHaveBeenCalled();
    });
  });
});

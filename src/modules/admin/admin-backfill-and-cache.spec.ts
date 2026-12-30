import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminController } from './admin.controller';
import { AdminCatalogService } from './services/admin-catalog.service';
import { RedisService } from '../redis/redis.service';
import {
  extractMetadataFromGroupedResults,
  runAuthorBackfill,
  type BackfillPrismaClient,
} from '../../scripts/backfill-authors';

interface MockBookRow {
  id: number;
  title: string;
  normalizedTitle: string | null;
  phoneticTitle: string | null;
  author: string | null;
  phoneticAuthor: string | null;
  isbn: string | null;
  publisher: string | null;
  link: string;
}

interface MockSearchLogRow {
  id: number;
  groupedResults: unknown;
}

interface MockAuthorRow {
  id: number;
  canonicalName: string;
  normalizedName: string;
  phoneticKey: string;
}

interface MockAliasRow {
  id: number;
  authorId: number;
  alias: string;
  normalizedName: string;
  phoneticKey: string;
}

interface MockBookAuthorRow {
  bookId: number;
  authorId: number;
}

function createInMemoryBackfillDb(
  initialBooks: MockBookRow[],
  initialLogs: MockSearchLogRow[],
) {
  const books = initialBooks.map((b) => ({ ...b }));
  const logs = initialLogs.map((l) => ({ ...l }));
  const authors: MockAuthorRow[] = [];
  const aliases: MockAliasRow[] = [];
  const bookAuthors: MockBookAuthorRow[] = [];
  let nextAuthorId = 1;
  let nextAliasId = 1;

  const prisma = {
    searchLog: {
      findMany: jest.fn().mockImplementation(
        (args: {
          take: number;
          skip?: number;
          cursor?: { id: number };
        }) => {
          const nonNull = logs
            .filter((l) => l.groupedResults !== null && l.groupedResults !== undefined)
            .sort((a, b) => a.id - b.id);
          let startIdx = 0;
          if (args.cursor?.id !== undefined) {
            const idx = nonNull.findIndex((l) => l.id === args.cursor?.id);
            startIdx = idx >= 0 ? idx + (args.skip ?? 0) : nonNull.length;
          }
          return Promise.resolve(nonNull.slice(startIdx, startIdx + args.take));
        },
      ),
    },
    book: {
      findMany: jest.fn().mockImplementation(
        (args: {
          take?: number;
          skip?: number;
          cursor?: { id: number };
          where?: { link?: { in: string[] } };
        }) => {
          if (args.where?.link?.in) {
            const linkSet = new Set(args.where.link.in);
            return Promise.resolve(books.filter((b) => linkSet.has(b.link)));
          }
          const sorted = [...books].sort((a, b) => a.id - b.id);
          let startIdx = 0;
          if (args.cursor?.id !== undefined) {
            const idx = sorted.findIndex((b) => b.id === args.cursor?.id);
            startIdx = idx >= 0 ? idx + (args.skip ?? 0) : sorted.length;
          }
          const take = args.take ?? sorted.length;
          return Promise.resolve(sorted.slice(startIdx, startIdx + take));
        },
      ),
      update: jest.fn().mockImplementation(
        ({
          where,
          data,
        }: {
          where: { id: number };
          data: Partial<MockBookRow>;
        }) => {
          const found = books.find((b) => b.id === where.id);
          if (!found) {
            return Promise.reject(new Error(`Book ${where.id} not found`));
          }
          Object.assign(found, data);
          return Promise.resolve(found);
        },
      ),
      count: jest.fn().mockImplementation(
        (args?: { where?: { AND?: unknown[] } }) => {
          if (args?.where?.AND) {
            return Promise.resolve(
              books.filter((b) => Boolean(b.author && b.author.trim())).length,
            );
          }
          return Promise.resolve(books.length);
        },
      ),
    },
    author: {
      findFirst: jest
        .fn()
        .mockImplementation(({ where }: { where: { normalizedName: string } }) =>
          Promise.resolve(
            authors.find((a) => a.normalizedName === where.normalizedName) ??
              null,
          ),
        ),
      findUnique: jest
        .fn()
        .mockImplementation(({ where }: { where: { canonicalName: string } }) =>
          Promise.resolve(
            authors.find((a) => a.canonicalName === where.canonicalName) ?? null,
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
          const row: MockAuthorRow = {
            id: nextAuthorId++,
            canonicalName: data.canonicalName,
            normalizedName: data.normalizedName,
            phoneticKey: data.phoneticKey,
          };
          authors.push(row);
          return Promise.resolve(row);
        },
      ),
      count: jest.fn().mockImplementation(() => Promise.resolve(authors.length)),
    },
    authorAlias: {
      findFirst: jest
        .fn()
        .mockImplementation(({ where }: { where: { normalizedName: string } }) =>
          Promise.resolve(
            aliases.find((a) => a.normalizedName === where.normalizedName) ??
              null,
          ),
        ),
      findUnique: jest.fn().mockImplementation(
        ({
          where,
        }: {
          where: {
            authorId_normalizedName: { authorId: number; normalizedName: string };
          };
        }) =>
          Promise.resolve(
            aliases.find(
              (a) =>
                a.authorId === where.authorId_normalizedName.authorId &&
                a.normalizedName ===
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
          const row: MockAliasRow = {
            id: nextAliasId++,
            authorId: data.authorId,
            alias: data.alias,
            normalizedName: data.normalizedName,
            phoneticKey: data.phoneticKey,
          };
          aliases.push(row);
          return Promise.resolve(row);
        },
      ),
      count: jest.fn().mockImplementation(() => Promise.resolve(aliases.length)),
    },
    bookAuthor: {
      findUnique: jest.fn().mockImplementation(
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
      create: jest.fn().mockImplementation(
        ({ data }: { data: { bookId: number; authorId: number } }) => {
          bookAuthors.push({ bookId: data.bookId, authorId: data.authorId });
          return Promise.resolve(data);
        },
      ),
      count: jest
        .fn()
        .mockImplementation(() => Promise.resolve(bookAuthors.length)),
    },
  };

  return { prisma, books, authors, aliases, bookAuthors };
}

describe('Historical SearchLog Author Backfill & Admin Cache Refresh', () => {
  describe('1. extractMetadataFromGroupedResults & runAuthorBackfill (SearchLog recovery + dedup)', () => {
    it('extracts author, isbn, publisher, and link from nested groupedResults JSONB', () => {
      const grouped = [
        {
          Intermezzo: {
            books: {
              '1': [
                {
                  title: 'Intermezzo',
                  author: 'Михайло Коцюбинський',
                  isbn: '978-617-07-0506-8',
                  publisher: 'Знання',
                  link: 'https://vivat.com.ua/product/intermezzo/',
                },
              ],
              '2': [
                {
                  title: 'Intermezzo (E-book)',
                  author: 'Михайло Коцюбинський',
                  isbn: null,
                  publisher: null,
                  link: 'https://yakaboo.ua/intermezzo.html',
                },
              ],
            },
            similarity: 0.94,
          },
        },
      ];

      const { entries } = extractMetadataFromGroupedResults(grouped);
      expect(entries).toHaveLength(2);
      expect(entries[0]).toEqual({
        link: 'https://vivat.com.ua/product/intermezzo/',
        author: 'Михайло Коцюбинський',
        isbn: '9786170705068',
        publisher: 'Знання',
      });
      expect(entries[1].author).toBe('Михайло Коцюбинський');
    });

    it('recovers missing Book.author/isbn/publisher from SearchLog.groupedResults, deduplicates reversed names, harvests standalone authors, and is idempotent', async () => {
      const db = createInMemoryBackfillDb(
        [
          {
            id: 1,
            title: 'Інтернат',
            normalizedTitle: null,
            phoneticTitle: null,
            author: null,
            phoneticAuthor: null,
            isbn: null,
            publisher: null,
            link: 'https://vivat.com.ua/internat',
          },
          {
            id: 2,
            title: 'Ворошиловград',
            normalizedTitle: null,
            phoneticTitle: null,
            author: null,
            phoneticAuthor: null,
            isbn: null,
            publisher: null,
            link: 'https://yakaboo.ua/voroshylovhrad',
          },
          {
            id: 3,
            title: '1984',
            normalizedTitle: '1984',
            phoneticTitle: '1984',
            author: 'Джордж Орвелл',
            phoneticAuthor: null,
            isbn: '9786171234567',
            publisher: 'Видавництво Жупанського',
            link: 'https://vivat.com.ua/1984',
          },
        ],
        [
          {
            id: 101,
            groupedResults: [
              {
                Інтернат: {
                  books: {
                    '1': [
                      {
                        title: 'Інтернат',
                        author: 'Сергій Жадан',
                        isbn: '978-966-97679-0-5',
                        publisher: 'Meridian Czernowitz',
                        link: 'https://vivat.com.ua/internat',
                      },
                    ],
                  },
                },
              },
            ],
          },
          {
            id: 102,
            groupedResults: [
              {
                Ворошиловград: {
                  books: {
                    '1': [
                      {
                        title: 'Ворошиловград',
                        // Reversed order of the exact same author -> must collapse into 1 canonical Author!
                        author: 'Жадан Сергій',
                        isbn: null,
                        publisher: null,
                        link: 'https://yakaboo.ua/voroshylovhrad',
                      },
                    ],
                  },
                },
              },
              {
                'Тіні забутих предків': {
                  books: {
                    '1': [
                      {
                        title: 'Тіні забутих предків',
                        // Standalone author whose link is NOT in Book table
                        author: 'Михайло Коцюбинський',
                        link: 'https://megogo.ua/not-in-book-table',
                      },
                    ],
                  },
                },
              },
              {
                '1984': {
                  books: {
                    '1': [
                      {
                        title: '1984',
                        // Must NOT overwrite existing Book.author ("Джордж Орвелл")
                        author: 'George Orwell',
                        link: 'https://vivat.com.ua/1984',
                      },
                    ],
                  },
                },
              },
            ],
          },
        ],
      );

      const firstRun = await runAuthorBackfill(
        db.prisma as unknown as BackfillPrismaClient,
        { logger: () => undefined },
      );

      expect(firstRun.search_logs_scanned).toBe(2);
      expect(firstRun.books_recovered_from_logs).toBe(2);
      expect(firstRun.books_scanned).toBe(3);

      // Book 1 & Book 2 recovered from SearchLog
      expect(db.books[0].author).toBe('Сергій Жадан');
      expect(db.books[0].isbn).toBe('9789669767905');
      expect(db.books[0].publisher).toBe('Meridian Czernowitz');
      expect(db.books[1].author).toBe('Жадан Сергій');

      // Book 3 kept its existing author (never overwritten)
      expect(db.books[2].author).toBe('Джордж Орвелл');

      // Reversed name ("Жадан Сергій") collapsed into "Сергій Жадан" -> 1 Author for both books!
      const zhadanAuthors = db.authors.filter((a) =>
        a.canonicalName.includes('Жадан'),
      );
      expect(zhadanAuthors).toHaveLength(1);
      expect(
        db.bookAuthors.filter((ba) => ba.authorId === zhadanAuthors[0].id),
      ).toHaveLength(2);

      // Standalone author from SearchLog (not in Book table) was still harvested into Author + AuthorAlias
      expect(
        db.authors.some((a) => a.canonicalName === 'Михайло Коцюбинський'),
      ).toBe(true);

      // Second run must be 100% idempotent
      const secondRun = await runAuthorBackfill(
        db.prisma as unknown as BackfillPrismaClient,
        { logger: () => undefined },
      );
      expect(secondRun.books_recovered_from_logs).toBe(0);
      expect(secondRun.books_updated).toBe(0);
      expect(secondRun.authors_created).toBe(0);
      expect(secondRun.aliases_created).toBe(0);
      expect(secondRun.links_created).toBe(0);
    });
  });

  describe('2. RedisService.deleteByPrefix (non-blocking SCAN + memory fallback)', () => {
    it('deletes only matching prefix keys in memory fallback mode', async () => {
      const redis = new RedisService();
      await redis.set('search:жадан', '[]', 600);
      await redis.set('search:орвел', '[]', 600);
      await redis.set('catalog:query:1984', '[]', 600);
      await redis.set('rate_limit:123', '1', 60);

      const clearedSearch = await redis.deleteByPrefix('search:');
      expect(clearedSearch).toBe(2);
      expect(await redis.get('search:жадан')).toBeNull();
      expect(await redis.get('search:орвел')).toBeNull();
      expect(await redis.get('catalog:query:1984')).toBe('[]');
      expect(await redis.get('rate_limit:123')).toBe('1');
    });

    it('uses cursor-based SCAN + DEL when connected to a Redis client', async () => {
      const redis = new RedisService();
      const scanMock = jest
        .fn()
        .mockResolvedValueOnce(['42', ['search:a', 'search:b']])
        .mockResolvedValueOnce(['0', ['search:c']]);
      const delMock = jest
        .fn()
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(1);

      (redis as unknown as { client: unknown; useMemoryFallback: boolean }).client =
        {
          scan: scanMock,
          del: delMock,
        };
      (
        redis as unknown as { useMemoryFallback: boolean }
      ).useMemoryFallback = false;

      const cleared = await redis.deleteByPrefix('search:');
      expect(cleared).toBe(3);
      expect(scanMock).toHaveBeenNthCalledWith(
        1,
        '0',
        'MATCH',
        'search:*',
        'COUNT',
        200,
      );
      expect(scanMock).toHaveBeenNthCalledWith(
        2,
        '42',
        'MATCH',
        'search:*',
        'COUNT',
        200,
      );
      expect(delMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('3. AdminCatalogService backfill job, concurrency guard, and cache clear endpoints', () => {
    it('starts background author backfill, prevents concurrent duplicates, clears search/catalog caches, and reports status + catalog_counts', async () => {
      const db = createInMemoryBackfillDb(
        [
          {
            id: 1,
            title: 'Месопотамія',
            normalizedTitle: null,
            phoneticTitle: null,
            author: null,
            phoneticAuthor: null,
            isbn: null,
            publisher: null,
            link: 'https://vivat.com.ua/mesopotamia',
          },
        ],
        [
          {
            id: 50,
            groupedResults: [
              {
                Месопотамія: {
                  books: {
                    '1': [
                      {
                        title: 'Месопотамія',
                        author: 'Сергій Жадан',
                        link: 'https://vivat.com.ua/mesopotamia',
                      },
                    ],
                  },
                },
              },
            ],
          },
        ],
      );

      const redis = new RedisService();
      await redis.set('search:жадан', '[]', 600);
      await redis.set('catalog:query:жадан', '[]', 600);
      await redis.set('other:key', 'keep', 600);

      const config = { get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService;
      const service = new AdminCatalogService(
        db.prisma as never,
        config,
        undefined,
        undefined,
        undefined,
        undefined,
        redis,
      );

      // Before starting, status is idle with initial DB counts
      const idleStatus = await service.getAuthorBackfillStatus();
      expect(idleStatus.status).toBe('idle');
      expect(idleStatus.catalog_counts.total_books).toBe(1);
      expect(idleStatus.catalog_counts.books_with_author).toBe(0);

      // Start background job
      const started = service.startAuthorBackfill({
        include_search_logs: true,
        clear_cache: true,
      });
      expect(started.status).toBe('running');
      expect(started.already_running).toBe(false);
      expect(started.job_id).toMatch(/^backfill-/);

      // Concurrent trigger returns already_running: true with same job_id
      const duplicate = service.startAuthorBackfill();
      expect(duplicate.already_running).toBe(true);
      expect(duplicate.job_id).toBe(started.job_id);

      // Wait for completion
      await service.waitForActiveBackfill();

      const completed = await service.getAuthorBackfillStatus();
      expect(completed.status).toBe('completed');
      expect(completed.phase).toBe('completed');
      expect(completed.cache_keys_cleared).toBe(2);
      expect(completed.stats.books_recovered_from_logs).toBe(1);
      expect(completed.stats.authors_created).toBe(1);
      expect(completed.catalog_counts).toEqual({
        total_books: 1,
        books_with_author: 1,
        total_authors: 1,
        total_aliases: 3,
        total_book_author_links: 1,
      });

      // Stale search & catalog cache keys cleared; unrelated keys untouched
      expect(await redis.get('search:жадан')).toBeNull();
      expect(await redis.get('catalog:query:жадан')).toBeNull();
      expect(await redis.get('other:key')).toBe('keep');
    });

    it('validates backfill options and cache clear scope strictly', async () => {
      const config = { get: jest.fn().mockReturnValue(undefined) } as unknown as ConfigService;
      const service = new AdminCatalogService({} as never, config);

      expect(() =>
        service.startAuthorBackfill({ include_search_logs: 'yes' }),
      ).toThrow(BadRequestException);
      expect(() => service.startAuthorBackfill({ clear_cache: 1 })).toThrow(
        BadRequestException,
      );
      await expect(service.clearSearchCache('rate_limit')).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.clearSearchCache('*')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('routes POST/GET /api/admin/catalog/backfill-authors and POST /api/admin/cache/clear through AdminController', async () => {
      const catalogMock = {
        startAuthorBackfill: jest.fn().mockReturnValue({
          job_id: 'backfill-1',
          status: 'running',
          already_running: false,
          phase: 'search_logs',
          include_search_logs: true,
          clear_cache: true,
          started_at: '2026-12-30T00:00:00.000Z',
          finished_at: null,
          cache_keys_cleared: 0,
          error: null,
          stats: {
            search_logs_scanned: 0,
            books_recovered_from_logs: 0,
            books_scanned: 0,
            books_updated: 0,
            authors_created: 0,
            aliases_created: 0,
            links_created: 0,
          },
        }),
        getAuthorBackfillStatus: jest.fn().mockResolvedValue({
          job_id: 'backfill-1',
          status: 'completed',
          catalog_counts: {
            total_books: 67036,
            books_with_author: 11408,
            total_authors: 2317,
            total_aliases: 6900,
            total_book_author_links: 11400,
          },
        }),
        clearSearchCache: jest.fn().mockResolvedValue({
          ok: true,
          scope: 'search',
          keys_cleared: 42,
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

      const startRes = controller.startCatalogAuthorBackfill({
        include_search_logs: true,
        clear_cache: true,
      });
      expect(startRes.job_id).toBe('backfill-1');
      expect(catalogMock.startAuthorBackfill).toHaveBeenCalledWith({
        include_search_logs: true,
        clear_cache: true,
      });

      const statusRes = await controller.getCatalogAuthorBackfillStatus();
      expect(statusRes.catalog_counts.total_authors).toBe(2317);

      const cacheRes = await controller.clearCache({ scope: 'search' });
      expect(cacheRes).toEqual({ ok: true, scope: 'search', keys_cleared: 42 });
      expect(catalogMock.clearSearchCache).toHaveBeenCalledWith('search');
    });
  });
});

import 'dotenv/config';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { normalizeString } from '../modules/books/utils/normalizeString';
import { normalizeIsbn } from '../modules/books/utils/isbn.util';
import { toPhoneticKey } from '../modules/books/utils/phonetic.util';
import { extractAuthorVariants } from '../modules/books/catalog/author-catalog.service';

const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_SEARCH_LOG_BATCH_SIZE = 200;
const LINK_FLUSH_BATCH_SIZE = 200;

export type AuthorBackfillPhase = 'search_logs' | 'books' | 'completed';

export interface AuthorBackfillStats {
  search_logs_scanned: number;
  books_recovered_from_logs: number;
  books_scanned: number;
  books_updated: number;
  authors_created: number;
  aliases_created: number;
  links_created: number;
}

export interface AuthorBackfillOptions {
  batchSize?: number;
  searchLogBatchSize?: number;
  includeSearchLogs?: boolean;
  onProgress?: (
    phase: AuthorBackfillPhase,
    stats: AuthorBackfillStats,
  ) => void;
  logger?: (message: string) => void;
}

export interface BackfillBookRow {
  id: number;
  title: string;
  normalizedTitle: string | null;
  phoneticTitle: string | null;
  author: string | null;
  phoneticAuthor: string | null;
  isbn: string | null;
  publisher?: string | null;
  link?: string;
}

export interface BackfillPrismaClient {
  searchLog?: {
    findMany: (args: {
      take: number;
      skip?: number;
      cursor?: { id: number };
      where?: Record<string, unknown>;
      orderBy: { id: 'asc' };
      select: {
        id: true;
        groupedResults: true;
      };
    }) => Promise<
      Array<{
        id: number;
        groupedResults: unknown;
      }>
    >;
  };
  book: {
    findMany: (args: {
      take?: number;
      skip?: number;
      cursor?: { id: number };
      where?: { link?: { in: string[] } };
      orderBy?: { id: 'asc' };
      select: {
        id: true;
        title: true;
        normalizedTitle: true;
        phoneticTitle: true;
        author: true;
        phoneticAuthor: true;
        isbn: true;
        publisher?: true;
        link?: true;
      };
    }) => Promise<BackfillBookRow[]>;
    update: (args: {
      where: { id: number };
      data: {
        normalizedTitle?: string;
        phoneticTitle?: string | null;
        author?: string;
        phoneticAuthor?: string | null;
        isbn?: string;
        publisher?: string;
      };
    }) => Promise<unknown>;
  };
  author: {
    findFirst: (args: {
      where: { normalizedName: string };
      select: { id: true };
    }) => Promise<{ id: number } | null>;
    findUnique: (args: {
      where: { canonicalName: string };
      select: { id: true };
    }) => Promise<{ id: number } | null>;
    create: (args: {
      data: {
        canonicalName: string;
        normalizedName: string;
        phoneticKey: string;
      };
      select: { id: true };
    }) => Promise<{ id: number }>;
  };
  authorAlias: {
    findFirst: (args: {
      where: { normalizedName: string };
      select: { authorId: true };
    }) => Promise<{ authorId: number } | null>;
    findUnique: (args: {
      where: {
        authorId_normalizedName: {
          authorId: number;
          normalizedName: string;
        };
      };
      select: { id: true };
    }) => Promise<{ id: number } | null>;
    create: (args: {
      data: {
        authorId: number;
        alias: string;
        normalizedName: string;
        phoneticKey: string;
      };
    }) => Promise<unknown>;
  };
  bookAuthor: {
    findUnique: (args: {
      where: {
        bookId_authorId: {
          bookId: number;
          authorId: number;
        };
      };
      select: { bookId: true };
    }) => Promise<{ bookId: number } | null>;
    create: (args: {
      data: {
        bookId: number;
        authorId: number;
      };
    }) => Promise<unknown>;
  };
}

interface RecoveredBookMetadata {
  author: string | null;
  isbn: string | null;
  publisher: string | null;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

function cleanOptionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Extracts per-link metadata (author, isbn, publisher) and raw author strings
 * from a historical SearchLog.groupedResults JSONB payload.
 */
export function extractMetadataFromGroupedResults(groupedResults: unknown): {
  entries: Array<{
    link: string | null;
    author: string | null;
    isbn: string | null;
    publisher: string | null;
  }>;
} {
  const entries: Array<{
    link: string | null;
    author: string | null;
    isbn: string | null;
    publisher: string | null;
  }> = [];

  if (!Array.isArray(groupedResults)) {
    return { entries };
  }

  for (const group of groupedResults) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      continue;
    }

    for (const groupData of Object.values(group as Record<string, unknown>)) {
      if (
        !groupData ||
        typeof groupData !== 'object' ||
        Array.isArray(groupData)
      ) {
        continue;
      }

      const booksObj = (groupData as { books?: unknown }).books;
      if (!booksObj || typeof booksObj !== 'object' || Array.isArray(booksObj)) {
        continue;
      }

      for (const formatList of Object.values(
        booksObj as Record<string, unknown>,
      )) {
        if (!Array.isArray(formatList)) {
          continue;
        }

        for (const item of formatList) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            continue;
          }
          const rec = item as Record<string, unknown>;
          const link = cleanOptionalText(rec.link);
          const author = cleanOptionalText(rec.author);
          const isbn = normalizeIsbn(cleanOptionalText(rec.isbn));
          const publisher = cleanOptionalText(rec.publisher);

          if (author || isbn || publisher) {
            entries.push({ link, author, isbn, publisher });
          }
        }
      }
    }
  }

  return { entries };
}

/**
 * Idempotent author catalog backfill:
 * 1. (Optional, enabled by default) Recovers historical author/isbn/publisher metadata
 *    from SearchLog.groupedResults JSONB onto Book rows missing those fields, and harvests
 *    all distinct historical authors into Author / AuthorAlias / BookAuthor.
 * 2. Normalizes Book.normalizedTitle, phoneticTitle, phoneticAuthor, and ISBN across all Books.
 * 3. Extracts canonical Authors and AuthorAliases from Book.author (respecting existing/merged aliases)
 *    and creates BookAuthor join rows without duplicates.
 */
export async function runAuthorBackfill(
  prisma: BackfillPrismaClient,
  options?: AuthorBackfillOptions,
): Promise<AuthorBackfillStats> {
  const batchSize = Math.max(1, options?.batchSize ?? DEFAULT_BATCH_SIZE);
  const searchLogBatchSize = Math.max(
    1,
    options?.searchLogBatchSize ?? DEFAULT_SEARCH_LOG_BATCH_SIZE,
  );
  const includeSearchLogs = options?.includeSearchLogs !== false;
  const log = options?.logger ?? ((msg: string) => console.log(msg));
  const notifyProgress = (phase: AuthorBackfillPhase) => {
    options?.onProgress?.(phase, { ...stats });
  };

  const stats: AuthorBackfillStats = {
    search_logs_scanned: 0,
    books_recovered_from_logs: 0,
    books_scanned: 0,
    books_updated: 0,
    authors_created: 0,
    aliases_created: 0,
    links_created: 0,
  };

  // In-memory dedup caches across both phases to avoid redundant DB roundtrips
  const authorIdByNormalizedName = new Map<string, number>();
  const knownAliasKeys = new Set<string>();
  const knownLinkKeys = new Set<string>();

  const ensureAuthorsForRawString = async (
    rawAuthor: string,
    bookId?: number,
  ): Promise<void> => {
    const variants = extractAuthorVariants(rawAuthor);
    for (const record of variants) {
      let authorId = authorIdByNormalizedName.get(record.normalizedName);

      if (authorId === undefined) {
        // 1. Respect merged authors via existing AuthorAlias match (also merges reversed-order names)
        const existingAlias = await prisma.authorAlias.findFirst({
          where: { normalizedName: record.normalizedName },
          select: { authorId: true },
        });
        if (existingAlias?.authorId) {
          authorId = existingAlias.authorId;
        }
      }

      if (authorId === undefined) {
        // 2. Match existing Author case-insensitively via normalizedName
        const existingByNorm = await prisma.author.findFirst({
          where: { normalizedName: record.normalizedName },
          select: { id: true },
        });
        if (existingByNorm?.id) {
          authorId = existingByNorm.id;
        }
      }

      if (authorId === undefined) {
        // 3. Match existing Author by exact canonicalName
        const existingByCanonical = await prisma.author.findUnique({
          where: { canonicalName: record.canonicalName },
          select: { id: true },
        });
        if (existingByCanonical?.id) {
          authorId = existingByCanonical.id;
        }
      }

      if (authorId === undefined) {
        // 4. Create new canonical Author (safe against concurrent P2002 race)
        try {
          const created = await prisma.author.create({
            data: {
              canonicalName: record.canonicalName,
              normalizedName: record.normalizedName,
              phoneticKey: record.phoneticKey,
            },
            select: { id: true },
          });
          authorId = created.id;
          stats.authors_created += 1;
        } catch (error) {
          if (!isUniqueConstraintError(error)) {
            throw error;
          }
          const raced = await prisma.author.findUnique({
            where: { canonicalName: record.canonicalName },
            select: { id: true },
          });
          if (!raced) {
            throw error;
          }
          authorId = raced.id;
        }
      }

      authorIdByNormalizedName.set(record.normalizedName, authorId);

      // Upsert/insert missing AuthorAlias rows idempotently
      for (const alias of record.aliases) {
        // Cache multi-word aliases (e.g. reversed "жадан сергій") in memory so reversed variants collapse cleanly
        if (
          alias.normalizedName.includes(' ') &&
          !authorIdByNormalizedName.has(alias.normalizedName)
        ) {
          authorIdByNormalizedName.set(alias.normalizedName, authorId);
        }

        const aliasKey = `${authorId}:${alias.normalizedName}`;
        if (knownAliasKeys.has(aliasKey)) {
          continue;
        }

        const existingAliasRow = await prisma.authorAlias.findUnique({
          where: {
            authorId_normalizedName: {
              authorId,
              normalizedName: alias.normalizedName,
            },
          },
          select: { id: true },
        });

        if (!existingAliasRow) {
          try {
            await prisma.authorAlias.create({
              data: {
                authorId,
                alias: alias.alias,
                normalizedName: alias.normalizedName,
                phoneticKey: alias.phoneticKey,
              },
            });
            stats.aliases_created += 1;
          } catch (error) {
            if (!isUniqueConstraintError(error)) {
              throw error;
            }
          }
        }

        knownAliasKeys.add(aliasKey);
      }

      // Insert missing BookAuthor link idempotently when bookId is known
      if (typeof bookId === 'number' && bookId > 0) {
        const linkKey = `${bookId}:${authorId}`;
        if (!knownLinkKeys.has(linkKey)) {
          const existingLink = await prisma.bookAuthor.findUnique({
            where: {
              bookId_authorId: {
                bookId,
                authorId,
              },
            },
            select: { bookId: true },
          });

          if (!existingLink) {
            try {
              await prisma.bookAuthor.create({
                data: {
                  bookId,
                  authorId,
                },
              });
              stats.links_created += 1;
            } catch (error) {
              if (!isUniqueConstraintError(error)) {
                throw error;
              }
            }
          }

          knownLinkKeys.add(linkKey);
        }
      }
    }
  };

  log(
    '[backfill:authors] Starting historical SearchLog recovery and Book/Author/Alias/BookAuthor backfill...',
  );

  // Phase 1: Recover missing Book.author / isbn / publisher and historical authors from SearchLog.groupedResults
  if (includeSearchLogs && typeof prisma.searchLog?.findMany === 'function') {
    notifyProgress('search_logs');

    const pendingByLink = new Map<string, RecoveredBookMetadata>();
    const processedLinks = new Set<string>();
    const standaloneAuthors = new Set<string>();
    let logCursorId: number | undefined;

    const flushPendingLinks = async () => {
      if (pendingByLink.size === 0) return;

      const links = Array.from(pendingByLink.keys());
      const snapshot = new Map(pendingByLink);
      pendingByLink.clear();

      for (const link of links) {
        processedLinks.add(link);
      }

      const matchedBooks = await prisma.book.findMany({
        where: { link: { in: links } },
        select: {
          id: true,
          link: true,
          title: true,
          normalizedTitle: true,
          phoneticTitle: true,
          author: true,
          phoneticAuthor: true,
          isbn: true,
          publisher: true,
        },
      });

      for (const book of matchedBooks) {
        if (!book.link) continue;
        const recovered = snapshot.get(book.link);
        if (!recovered) continue;

        const existingAuthor = cleanOptionalText(book.author);
        const existingIsbn = cleanOptionalText(book.isbn);
        const existingPublisher = cleanOptionalText(book.publisher);

        const nextAuthor = existingAuthor ?? recovered.author;
        const nextIsbn = existingIsbn
          ? (normalizeIsbn(existingIsbn) ?? existingIsbn)
          : recovered.isbn;
        const nextPublisher = existingPublisher ?? recovered.publisher;

        const updateData: {
          normalizedTitle?: string;
          phoneticTitle?: string | null;
          author?: string;
          phoneticAuthor?: string | null;
          isbn?: string;
          publisher?: string;
        } = {};

        let recoveredSomething = false;
        if (!existingAuthor && recovered.author) {
          updateData.author = recovered.author;
          updateData.phoneticAuthor = toPhoneticKey(recovered.author) || null;
          recoveredSomething = true;
        }
        if (!existingIsbn && recovered.isbn) {
          updateData.isbn = recovered.isbn;
          recoveredSomething = true;
        }
        if (!existingPublisher && recovered.publisher) {
          updateData.publisher = recovered.publisher;
          recoveredSomething = true;
        }

        if (recoveredSomething) {
          const nextNormalizedTitle = normalizeString(book.title);
          const nextPhoneticTitle = toPhoneticKey(book.title) || null;
          if (book.normalizedTitle !== nextNormalizedTitle) {
            updateData.normalizedTitle = nextNormalizedTitle;
          }
          if (book.phoneticTitle !== nextPhoneticTitle) {
            updateData.phoneticTitle = nextPhoneticTitle;
          }

          await prisma.book.update({
            where: { id: book.id },
            data: updateData,
          });
          stats.books_recovered_from_logs += 1;
          stats.books_updated += 1;
        }

        if (nextAuthor) {
          await ensureAuthorsForRawString(nextAuthor, book.id);
        }
        // Keep TypeScript happy if nextIsbn / nextPublisher were computed only for clarity
        void nextIsbn;
        void nextPublisher;
      }
    };

    while (true) {
      const logs = await prisma.searchLog.findMany({
        take: searchLogBatchSize,
        ...(logCursorId !== undefined
          ? { skip: 1, cursor: { id: logCursorId } }
          : {}),
        where: {
          groupedResults: {
            not: Prisma.AnyNull,
          },
        },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          groupedResults: true,
        },
      });

      if (logs.length === 0) {
        break;
      }

      for (const row of logs) {
        stats.search_logs_scanned += 1;
        const { entries } = extractMetadataFromGroupedResults(
          row.groupedResults,
        );

        for (const entry of entries) {
          if (entry.author) {
            standaloneAuthors.add(entry.author);
          }
          if (!entry.link || processedLinks.has(entry.link)) {
            continue;
          }
          const existing = pendingByLink.get(entry.link);
          if (!existing) {
            pendingByLink.set(entry.link, {
              author: entry.author,
              isbn: entry.isbn,
              publisher: entry.publisher,
            });
          } else {
            if (!existing.author && entry.author) {
              existing.author = entry.author;
            }
            if (!existing.isbn && entry.isbn) {
              existing.isbn = entry.isbn;
            }
            if (!existing.publisher && entry.publisher) {
              existing.publisher = entry.publisher;
            }
          }

          if (pendingByLink.size >= LINK_FLUSH_BATCH_SIZE) {
            await flushPendingLinks();
          }
        }
      }

      logCursorId = logs[logs.length - 1].id;
      notifyProgress('search_logs');
      log(
        `[backfill:authors] SearchLog pass: logs_scanned=${stats.search_logs_scanned}, books_recovered=${stats.books_recovered_from_logs}, authors_created=${stats.authors_created}`,
      );
    }

    await flushPendingLinks();

    // Ensure every distinct author discovered in SearchLog.groupedResults is harvested
    // even if its offer link is not currently present in the Book table.
    for (const rawAuthor of standaloneAuthors) {
      await ensureAuthorsForRawString(rawAuthor, undefined);
    }
    notifyProgress('search_logs');
  }

  // Phase 2: Scan all Book rows to normalize search fields and link BookAuthor rows
  notifyProgress('books');
  let cursorId: number | undefined;

  while (true) {
    const books = await prisma.book.findMany({
      take: batchSize,
      ...(cursorId !== undefined ? { skip: 1, cursor: { id: cursorId } } : {}),
      orderBy: { id: 'asc' },
      select: {
        id: true,
        title: true,
        normalizedTitle: true,
        phoneticTitle: true,
        author: true,
        phoneticAuthor: true,
        isbn: true,
      },
    });

    if (books.length === 0) {
      break;
    }

    for (const book of books) {
      stats.books_scanned += 1;

      const nextNormalizedTitle = normalizeString(book.title);
      const nextPhoneticTitle = toPhoneticKey(book.title) || null;
      const nextPhoneticAuthor = book.author
        ? toPhoneticKey(book.author) || null
        : null;
      const nextIsbn = book.isbn ? normalizeIsbn(book.isbn) : null;

      const needsBookUpdate =
        book.normalizedTitle !== nextNormalizedTitle ||
        book.phoneticTitle !== nextPhoneticTitle ||
        book.phoneticAuthor !== nextPhoneticAuthor ||
        (book.isbn !== null && nextIsbn !== null && book.isbn !== nextIsbn);

      if (needsBookUpdate) {
        await prisma.book.update({
          where: { id: book.id },
          data: {
            normalizedTitle: nextNormalizedTitle,
            phoneticTitle: nextPhoneticTitle,
            phoneticAuthor: nextPhoneticAuthor,
            ...(nextIsbn ? { isbn: nextIsbn } : {}),
          },
        });
        stats.books_updated += 1;
      }

      if (!book.author) {
        continue;
      }

      await ensureAuthorsForRawString(book.author, book.id);
    }

    cursorId = books[books.length - 1].id;
    notifyProgress('books');
    log(
      `[backfill:authors] Book pass: books_scanned=${stats.books_scanned}, books_updated=${stats.books_updated}, authors_created=${stats.authors_created}, aliases_created=${stats.aliases_created}, links_created=${stats.links_created}`,
    );
  }

  notifyProgress('completed');
  log(
    `[backfill:authors] Completed! search_logs_scanned=${stats.search_logs_scanned}, books_recovered_from_logs=${stats.books_recovered_from_logs}, books_scanned=${stats.books_scanned}, books_updated=${stats.books_updated}, authors_created=${stats.authors_created}, aliases_created=${stats.aliases_created}, links_created=${stats.links_created}`,
  );

  return stats;
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to run backfill:authors');
  }

  const pool = new Pool({ connectionString });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  try {
    await prisma.$connect();
    await runAuthorBackfill(prisma as unknown as BackfillPrismaClient);
  } finally {
    await prisma.$disconnect();
    await pool.end().catch(() => undefined);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('[backfill:authors] Fatal error:', error);
    process.exit(1);
  });
}

import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { normalizeString } from '../modules/books/utils/normalizeString';
import { normalizeIsbn } from '../modules/books/utils/isbn.util';
import { toPhoneticKey } from '../modules/books/utils/phonetic.util';
import { extractAuthorVariants } from '../modules/books/catalog/author-catalog.service';

const DEFAULT_BATCH_SIZE = 500;

export interface AuthorBackfillStats {
  books_scanned: number;
  books_updated: number;
  authors_created: number;
  aliases_created: number;
  links_created: number;
}

export interface BackfillPrismaClient {
  book: {
    findMany: (args: {
      take: number;
      skip?: number;
      cursor?: { id: number };
      orderBy: { id: 'asc' };
      select: {
        id: true;
        title: true;
        normalizedTitle: true;
        phoneticTitle: true;
        author: true;
        phoneticAuthor: true;
        isbn: true;
      };
    }) => Promise<
      Array<{
        id: number;
        title: string;
        normalizedTitle: string | null;
        phoneticTitle: string | null;
        author: string | null;
        phoneticAuthor: string | null;
        isbn: string | null;
      }>
    >;
    update: (args: {
      where: { id: number };
      data: {
        normalizedTitle: string;
        phoneticTitle: string | null;
        phoneticAuthor: string | null;
        isbn?: string;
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

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/**
 * Idempotent author catalog backfill:
 * 1. Normalizes Book.normalizedTitle, phoneticTitle, phoneticAuthor, and ISBN.
 * 2. Extracts canonical Authors and AuthorAliases from Book.author (respecting existing/merged aliases).
 * 3. Creates BookAuthor join rows linking each Book to its Author(s) without duplicates.
 */
export async function runAuthorBackfill(
  prisma: BackfillPrismaClient,
  options?: {
    batchSize?: number;
    logger?: (message: string) => void;
  },
): Promise<AuthorBackfillStats> {
  const batchSize = Math.max(1, options?.batchSize ?? DEFAULT_BATCH_SIZE);
  const log = options?.logger ?? ((msg: string) => console.log(msg));

  const stats: AuthorBackfillStats = {
    books_scanned: 0,
    books_updated: 0,
    authors_created: 0,
    aliases_created: 0,
    links_created: 0,
  };

  let cursorId: number | undefined;
  const authorIdByNormalizedName = new Map<string, number>();
  const knownAliasKeys = new Set<string>();
  const knownLinkKeys = new Set<string>();

  log(
    '[backfill:authors] Starting Book phonetic/ISBN, Author, AuthorAlias & BookAuthor backfill...',
  );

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

      const variants = extractAuthorVariants(book.author);
      for (const record of variants) {
        let authorId = authorIdByNormalizedName.get(record.normalizedName);

        if (authorId === undefined) {
          // 1. Respect merged authors via existing AuthorAlias match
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

        // Insert missing BookAuthor link idempotently
        const linkKey = `${book.id}:${authorId}`;
        if (!knownLinkKeys.has(linkKey)) {
          const existingLink = await prisma.bookAuthor.findUnique({
            where: {
              bookId_authorId: {
                bookId: book.id,
                authorId,
              },
            },
            select: { bookId: true },
          });

          if (!existingLink) {
            try {
              await prisma.bookAuthor.create({
                data: {
                  bookId: book.id,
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

    cursorId = books[books.length - 1].id;
    log(
      `[backfill:authors] Progress: books_scanned=${stats.books_scanned}, books_updated=${stats.books_updated}, authors_created=${stats.authors_created}, aliases_created=${stats.aliases_created}, links_created=${stats.links_created}`,
    );
  }

  log(
    `[backfill:authors] Completed! books_scanned=${stats.books_scanned}, books_updated=${stats.books_updated}, authors_created=${stats.authors_created}, aliases_created=${stats.aliases_created}, links_created=${stats.links_created}`,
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
    await runAuthorBackfill(prisma);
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

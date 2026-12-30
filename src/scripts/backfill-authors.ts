import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { normalizeString } from '../modules/books/utils/normalizeString';
import { normalizeIsbn } from '../modules/books/utils/isbn.util';
import { toPhoneticKey } from '../modules/books/utils/phonetic.util';
import { extractAuthorVariants } from '../modules/books/catalog/author-catalog.service';

const BATCH_SIZE = 500;

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to run backfill:authors');
  }

  const pool = new Pool({ connectionString });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  let cursorId: number | undefined;
  let processedBooks = 0;
  let updatedBooks = 0;
  const authorCache = new Map<string, number>();
  let harvestedAuthors = 0;
  let harvestedAliases = 0;

  try {
    await prisma.$connect();
    console.log(
      '[backfill:authors] Starting Book phonetic/ISBN & Author catalog backfill...',
    );

    while (true) {
      const books = await prisma.book.findMany({
        take: BATCH_SIZE,
        ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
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
        processedBooks += 1;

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
          updatedBooks += 1;
        }

        if (book.author) {
          const variants = extractAuthorVariants(book.author);
          for (const record of variants) {
            let authorId = authorCache.get(record.canonicalName);
            if (!authorId) {
              const authorRow = await prisma.author.upsert({
                where: { canonicalName: record.canonicalName },
                update: {
                  normalizedName: record.normalizedName,
                  phoneticKey: record.phoneticKey,
                },
                create: {
                  canonicalName: record.canonicalName,
                  normalizedName: record.normalizedName,
                  phoneticKey: record.phoneticKey,
                },
              });
              authorId = authorRow.id;
              authorCache.set(record.canonicalName, authorId);
              harvestedAuthors += 1;

              for (const alias of record.aliases) {
                await prisma.authorAlias.upsert({
                  where: {
                    authorId_normalizedName: {
                      authorId,
                      normalizedName: alias.normalizedName,
                    },
                  },
                  update: {
                    alias: alias.alias,
                    phoneticKey: alias.phoneticKey,
                  },
                  create: {
                    authorId,
                    alias: alias.alias,
                    normalizedName: alias.normalizedName,
                    phoneticKey: alias.phoneticKey,
                  },
                });
                harvestedAliases += 1;
              }
            }
          }
        }
      }

      cursorId = books[books.length - 1].id;
      console.log(
        `[backfill:authors] Processed ${processedBooks} books (${updatedBooks} updated, ${harvestedAuthors} authors, ${harvestedAliases} aliases)`,
      );
    }

    console.log(
      `[backfill:authors] Done! Books processed: ${processedBooks}, Books updated: ${updatedBooks}, Authors upserted: ${harvestedAuthors}, Aliases upserted: ${harvestedAliases}`,
    );
  } finally {
    await prisma.$disconnect();
    await pool.end().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error('[backfill:authors] Fatal error:', error);
  process.exit(1);
});

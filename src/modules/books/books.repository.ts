import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { IBookInfo } from '../common/interfaces/api/book.info';
import { Book } from '@prisma/client';
import { normalizeString } from './utils/normalizeString';
import { normalizeIsbn } from './utils/isbn.util';
import { toPhoneticKey } from './utils/phonetic.util';
import {
  enrichPublishers,
  normalizeOfferPrice,
  normalizePublisherName,
} from './utils/publisher-enrichment.util';
import {
  canonicalFormatToCode,
  classifyOfferFormat,
} from './utils/offer-format.util';
import { AuthorCatalogService } from './catalog/author-catalog.service';

@Injectable()
export class BooksRepository {
  constructor(
    private prisma: PrismaService,
    private logger: Logger,
    @Optional() private readonly authorCatalog?: AuthorCatalogService,
  ) {}

  async getOrCreateQueryId(query: string): Promise<number> {
    const existingQuery = await this.prisma.query.findUnique({
      where: { query },
    });

    if (existingQuery) {
      return existingQuery.id;
    }

    const newQuery = await this.prisma.query.create({
      data: { query },
    });

    return newQuery.id;
  }

  async findBookIdsByLinks(links: string[]): Promise<Map<string, number>> {
    const uniqueLinks = Array.from(
      new Set(links.map((l) => l.trim()).filter(Boolean)),
    );
    const result = new Map<string, number>();
    if (
      uniqueLinks.length === 0 ||
      typeof this.prisma?.book?.findMany !== 'function'
    ) {
      return result;
    }

    try {
      const rows = await this.prisma.book.findMany({
        where: { link: { in: uniqueLinks } },
        select: { id: true, link: true },
      });
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (row.link && typeof row.id === 'number') {
            result.set(row.link, row.id);
          }
        }
      }
    } catch (error) {
      this.logger.warn(
        `Failed to resolve book IDs by link: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return result;
  }

  /**
   * Resolves persisted non-null publisher names for a batch of ISBNs via the indexed Book.isbn column.
   */
  async findPublishersByIsbns(
    isbns: Array<string | null | undefined>,
  ): Promise<Map<string, string>> {
    const uniqueIsbns = Array.from(
      new Set(
        isbns
          .map((isbn) => normalizeIsbn(isbn))
          .filter((isbn): isbn is string => Boolean(isbn)),
      ),
    );
    const result = new Map<string, string>();
    if (
      uniqueIsbns.length === 0 ||
      typeof this.prisma?.book?.findMany !== 'function'
    ) {
      return result;
    }

    try {
      const rows = await this.prisma.book.findMany({
        where: {
          isbn: { in: uniqueIsbns },
          publisher: { not: null },
        },
        select: {
          isbn: true,
          publisher: true,
          store: { select: { title: true } },
        },
      });
      if (Array.isArray(rows)) {
        const yakabooLocked = new Set<string>();
        for (const row of rows) {
          const cleanIsbn = normalizeIsbn(row.isbn);
          const cleanPublisher = normalizePublisherName(row.publisher);
          if (!cleanIsbn || !cleanPublisher) continue;

          const isYakaboo =
            (row.store?.title || '').toLowerCase() === 'yakaboo';
          if (isYakaboo) {
            result.set(cleanIsbn, cleanPublisher);
            yakabooLocked.add(cleanIsbn);
          } else if (!yakabooLocked.has(cleanIsbn) && !result.has(cleanIsbn)) {
            result.set(cleanIsbn, cleanPublisher);
          }
        }
      }
    } catch (error) {
      this.logger.warn(
        `Failed to resolve publishers by ISBN: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return result;
  }

  async saveBooks(unifiedBooks: IBookInfo[], queryId?: number | null) {
    const savedBooks: Book[] = [];
    const liveBooksToHarvest: Array<{ id?: number; author?: string | null }> =
      [];
    const formatNames: Record<number, string> = {
      1: 'Physical',
      2: 'E-book',
      3: 'Audio',
    };

    const existingPublisherByIsbn = await this.findPublishersByIsbns(
      unifiedBooks.map((b) => b.isbn),
    );
    const enrichedBooks = enrichPublishers(
      unifiedBooks,
      existingPublisherByIsbn,
    );
    const learnedPublisherByIsbn = new Map<string, string>();

    for (const book of enrichedBooks) {
      if (book.isCachedPrice) {
        continue;
      }

      try {
        const storeTitle = book.store;
        const store = await this.prisma.store.upsert({
          where: { title: storeTitle },
          update: {},
          create: { title: storeTitle },
        });

        const resolvedFormatCode = canonicalFormatToCode(
          classifyOfferFormat(book),
        );
        const formatName = formatNames[resolvedFormatCode] || 'Physical';

        const format = await this.prisma.format.upsert({
          where: { title: formatName },
          update: {},
          create: { title: formatName },
        });

        const normalizedTitle = normalizeString(book.title);
        const phoneticTitle = toPhoneticKey(book.title) || null;
        const phoneticAuthor = book.author
          ? toPhoneticKey(book.author) || null
          : null;
        const cleanIsbn = normalizeIsbn(book.isbn);
        const cleanPublisher = normalizePublisherName(book.publisher);

        if (cleanIsbn && cleanPublisher) {
          learnedPublisherByIsbn.set(cleanIsbn, cleanPublisher);
        }

        const dbBook = await this.prisma.book.upsert({
          where: { link: book.link },
          update: {
            title: book.title,
            normalizedTitle,
            phoneticTitle,
            ...(book.author ? { author: book.author, phoneticAuthor } : {}),
            ...(cleanIsbn ? { isbn: cleanIsbn } : {}),
            ...(cleanPublisher ? { publisher: cleanPublisher } : {}),
            ...(resolvedFormatCode !== 1
              ? { format: { connect: { id: format.id } } }
              : {}),
            available: book.available ?? false,
          },
          create: {
            title: book.title,
            normalizedTitle,
            phoneticTitle,
            author: book.author ?? null,
            phoneticAuthor,
            isbn: cleanIsbn,
            publisher: cleanPublisher,
            link: book.link,
            store: {
              connect: {
                id: store.id,
              },
            },
            format: {
              connect: {
                id: format.id,
              },
            },
            available: book.available ?? false,
            ...(typeof queryId === 'number' && queryId > 0
              ? {
                  query: {
                    connect: {
                      id: queryId,
                    },
                  },
                }
              : {}),
          },
        });

        const validPrice = normalizeOfferPrice(book.price);
        if (validPrice !== null) {
          await this.prisma.bookPrice.create({
            data: { bookId: dbBook.id, price: validPrice },
          });
        }

        savedBooks.push(dbBook);
        liveBooksToHarvest.push({
          id: dbBook.id,
          author: book.author ?? dbBook.author,
        });
      } catch (error) {
        this.logger.error(`Failed to save book with link: ${book.link}`, error);
        liveBooksToHarvest.push({ author: book.author });
      }
    }

    // Progressively propagate any known ISBN->publisher onto sibling DB rows still missing publisher
    if (
      learnedPublisherByIsbn.size > 0 &&
      typeof this.prisma?.book?.updateMany === 'function'
    ) {
      for (const [isbn, publisher] of learnedPublisherByIsbn.entries()) {
        try {
          await this.prisma.book.updateMany({
            where: { isbn, publisher: null },
            data: { publisher },
          });
        } catch (error) {
          this.logger.warn(
            `Failed to backfill publisher for ISBN ${isbn}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    if (this.authorCatalog && liveBooksToHarvest.length > 0) {
      await this.authorCatalog.harvestAuthorsFromBooks(liveBooksToHarvest);
    }

    return savedBooks;
  }
}

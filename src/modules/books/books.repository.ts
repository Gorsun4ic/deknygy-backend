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
  private readonly storeIdCache = new Map<string, number>();
  private readonly formatIdCache = new Map<string, number>();

  private static readonly FORMAT_NAMES: Record<number, string> = {
    1: 'Physical',
    2: 'E-book',
    3: 'Audio',
  };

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

  private async ensureStoreIds(
    storeTitles: string[],
  ): Promise<Map<string, number>> {
    const uniqueTitles = Array.from(
      new Set(storeTitles.map((s) => s.trim()).filter(Boolean)),
    );
    const missing = uniqueTitles.filter(
      (title) => !this.storeIdCache.has(title),
    );

    if (missing.length > 0 && this.prisma?.store) {
      if (
        typeof this.prisma.store.findMany === 'function' &&
        typeof this.prisma.store.createMany === 'function'
      ) {
        const existing = await this.prisma.store.findMany({
          where: { title: { in: missing } },
          select: { id: true, title: true },
        });
        if (Array.isArray(existing)) {
          for (const row of existing) {
            if (row.title && typeof row.id === 'number') {
              this.storeIdCache.set(row.title, row.id);
            }
          }
        }

        const stillMissing = missing.filter(
          (title) => !this.storeIdCache.has(title),
        );
        if (stillMissing.length > 0) {
          await this.prisma.store.createMany({
            data: stillMissing.map((title) => ({ title })),
            skipDuplicates: true,
          });
          const created = await this.prisma.store.findMany({
            where: { title: { in: stillMissing } },
            select: { id: true, title: true },
          });
          if (Array.isArray(created)) {
            for (const row of created) {
              if (row.title && typeof row.id === 'number') {
                this.storeIdCache.set(row.title, row.id);
              }
            }
          }
        }
      } else if (typeof this.prisma.store.upsert === 'function') {
        const upserted = await Promise.all(
          missing.map((title) =>
            this.prisma.store.upsert({
              where: { title },
              update: {},
              create: { title },
              select: { id: true, title: true },
            }),
          ),
        );
        for (const row of upserted) {
          if (row?.title && typeof row.id === 'number') {
            this.storeIdCache.set(row.title, row.id);
          }
        }
      }
    }

    const resolved = new Map<string, number>();
    for (const title of uniqueTitles) {
      const id = this.storeIdCache.get(title);
      if (id !== undefined) {
        resolved.set(title, id);
      }
    }
    return resolved;
  }

  private async ensureFormatIds(
    formatTitles: string[],
  ): Promise<Map<string, number>> {
    const uniqueTitles = Array.from(
      new Set(formatTitles.map((f) => f.trim()).filter(Boolean)),
    );
    const missing = uniqueTitles.filter(
      (title) => !this.formatIdCache.has(title),
    );

    if (missing.length > 0 && this.prisma?.format) {
      if (
        typeof this.prisma.format.findMany === 'function' &&
        typeof this.prisma.format.createMany === 'function'
      ) {
        const existing = await this.prisma.format.findMany({
          where: { title: { in: missing } },
          select: { id: true, title: true },
        });
        if (Array.isArray(existing)) {
          for (const row of existing) {
            if (row.title && typeof row.id === 'number') {
              this.formatIdCache.set(row.title, row.id);
            }
          }
        }

        const stillMissing = missing.filter(
          (title) => !this.formatIdCache.has(title),
        );
        if (stillMissing.length > 0) {
          await this.prisma.format.createMany({
            data: stillMissing.map((title) => ({ title })),
            skipDuplicates: true,
          });
          const created = await this.prisma.format.findMany({
            where: { title: { in: stillMissing } },
            select: { id: true, title: true },
          });
          if (Array.isArray(created)) {
            for (const row of created) {
              if (row.title && typeof row.id === 'number') {
                this.formatIdCache.set(row.title, row.id);
              }
            }
          }
        }
      } else if (typeof this.prisma.format.upsert === 'function') {
        const upserted = await Promise.all(
          missing.map((title) =>
            this.prisma.format.upsert({
              where: { title },
              update: {},
              create: { title },
              select: { id: true, title: true },
            }),
          ),
        );
        for (const row of upserted) {
          if (row?.title && typeof row.id === 'number') {
            this.formatIdCache.set(row.title, row.id);
          }
        }
      }
    }

    const resolved = new Map<string, number>();
    for (const title of uniqueTitles) {
      const id = this.formatIdCache.get(title);
      if (id !== undefined) {
        resolved.set(title, id);
      }
    }
    return resolved;
  }

  /**
   * Fast, minimal critical-path persistence that ensures canonical Book rows exist
   * and returns their assigned numeric Book.id values for the returned search cards.
   * Deliberately omits BookPrice history, ISBN publisher backfill, and Author harvesting
   * so those heavy operations stay non-blocking in background saveBooks().
   */
  async ensureBookIds(books: IBookInfo[]): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (!Array.isArray(books) || books.length === 0 || !this.prisma?.book) {
      return result;
    }

    const uniqueByLink = new Map<string, IBookInfo>();
    for (const book of books) {
      const link = typeof book?.link === 'string' ? book.link.trim() : '';
      const title = typeof book?.title === 'string' ? book.title.trim() : '';
      if (!link || !title || uniqueByLink.has(link)) {
        continue;
      }
      uniqueByLink.set(link, book);
    }

    if (uniqueByLink.size === 0) {
      return result;
    }

    const dedupedBooks = Array.from(uniqueByLink.values());

    try {
      const storeTitles = dedupedBooks.map(
        (b) => (b.store || 'Unknown').trim() || 'Unknown',
      );
      const formatTitles = dedupedBooks.map((b) => {
        const code = canonicalFormatToCode(classifyOfferFormat(b));
        return BooksRepository.FORMAT_NAMES[code] || 'Physical';
      });

      const [storeIds, formatIds] = await Promise.all([
        this.ensureStoreIds(storeTitles),
        this.ensureFormatIds(formatTitles),
      ]);

      const rowsToInsert: Array<{
        title: string;
        normalizedTitle: string;
        phoneticTitle: string | null;
        author: string | null;
        phoneticAuthor: string | null;
        isbn: string | null;
        publisher: string | null;
        link: string;
        storeId: number;
        formatId: number;
        available: boolean;
      }> = [];

      for (const book of dedupedBooks) {
        const link = book.link.trim();
        const storeTitle = (book.store || 'Unknown').trim() || 'Unknown';
        const formatCode = canonicalFormatToCode(classifyOfferFormat(book));
        const formatTitle =
          BooksRepository.FORMAT_NAMES[formatCode] || 'Physical';
        const storeId = storeIds.get(storeTitle);
        const formatId = formatIds.get(formatTitle);
        if (storeId === undefined || formatId === undefined) {
          continue;
        }

        rowsToInsert.push({
          title: book.title,
          normalizedTitle: normalizeString(book.title),
          phoneticTitle: toPhoneticKey(book.title) || null,
          author: book.author ?? null,
          phoneticAuthor: book.author
            ? toPhoneticKey(book.author) || null
            : null,
          isbn: normalizeIsbn(book.isbn) ?? null,
          publisher: normalizePublisherName(book.publisher),
          link,
          storeId,
          formatId,
          available: book.available ?? false,
        });
      }

      if (rowsToInsert.length === 0) {
        return result;
      }

      if (
        typeof this.prisma.book.createMany === 'function' &&
        typeof this.prisma.book.findMany === 'function'
      ) {
        await this.prisma.book.createMany({
          data: rowsToInsert,
          skipDuplicates: true,
        });
        const persisted = await this.prisma.book.findMany({
          where: { link: { in: rowsToInsert.map((r) => r.link) } },
          select: { id: true, link: true },
        });
        if (Array.isArray(persisted)) {
          for (const row of persisted) {
            if (row.link && typeof row.id === 'number') {
              result.set(row.link, row.id);
              result.set(row.link.trim(), row.id);
            }
          }
        }
      } else if (typeof this.prisma.book.upsert === 'function') {
        const upserted = await Promise.all(
          rowsToInsert.map((row) =>
            this.prisma.book.upsert({
              where: { link: row.link },
              update: {},
              create: {
                title: row.title,
                normalizedTitle: row.normalizedTitle,
                phoneticTitle: row.phoneticTitle,
                author: row.author,
                phoneticAuthor: row.phoneticAuthor,
                isbn: row.isbn,
                publisher: row.publisher,
                link: row.link,
                store: { connect: { id: row.storeId } },
                format: { connect: { id: row.formatId } },
                available: row.available,
              },
              select: { id: true, link: true },
            }),
          ),
        );
        for (const row of upserted) {
          if (row?.link && typeof row.id === 'number') {
            result.set(row.link, row.id);
            result.set(row.link.trim(), row.id);
          }
        }
      }
    } catch (error) {
      this.logger.warn(
        `Failed to ensure canonical book IDs: ${error instanceof Error ? error.message : String(error)}`,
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

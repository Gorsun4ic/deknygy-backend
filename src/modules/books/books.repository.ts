import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { IBookInfo } from '../common/interfaces/api/book.info';
import { Book } from '@prisma/client';
import { normalizeString } from './utils/normalizeString';
import { normalizeIsbn } from './utils/isbn.util';
import { toPhoneticKey } from './utils/phonetic.util';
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

  async saveBooks(unifiedBooks: IBookInfo[], queryId?: number | null) {
    const savedBooks: Book[] = [];
    const liveBooksToHarvest: Array<{ id?: number; author?: string | null }> =
      [];
    const formatNames: Record<number, string> = {
      1: 'Physical',
      2: 'E-book',
      3: 'Audio',
    };

    for (const book of unifiedBooks) {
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

        const formatName = formatNames[book.format] || 'Physical';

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

        const dbBook = await this.prisma.book.upsert({
          where: { link: book.link },
          update: {
            title: book.title,
            normalizedTitle,
            phoneticTitle,
            ...(book.author ? { author: book.author, phoneticAuthor } : {}),
            ...(cleanIsbn ? { isbn: cleanIsbn } : {}),
            ...(book.publisher ? { publisher: book.publisher } : {}),
            available: book.available ?? false,
          },
          create: {
            title: book.title,
            normalizedTitle,
            phoneticTitle,
            author: book.author ?? null,
            phoneticAuthor,
            isbn: cleanIsbn,
            publisher: book.publisher ?? null,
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

        if (
          book.price != null &&
          !isNaN(book.price) &&
          isFinite(book.price) &&
          book.price >= 0
        ) {
          await this.prisma.bookPrice.create({
            data: { bookId: dbBook.id, price: book.price },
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

    if (this.authorCatalog && liveBooksToHarvest.length > 0) {
      await this.authorCatalog.harvestAuthorsFromBooks(liveBooksToHarvest);
    }

    return savedBooks;
  }
}

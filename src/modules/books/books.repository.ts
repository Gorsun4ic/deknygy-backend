import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { IBookInfo } from '../common/interfaces/api/book.info';
import { Book } from '@prisma/client';
import { normalizeString } from './utils/normalizeString';
import { removeSymbolsExceptNumbers } from './utils/getNumbersFromString';

@Injectable()
export class BooksRepository {
  constructor(
    private prisma: PrismaService,
    private logger: Logger,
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

  async saveBooks(unifiedBooks: IBookInfo[], queryId: number) {
    const savedBooks: Book[] = [];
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
        const cleanIsbn = book.isbn
          ? removeSymbolsExceptNumbers(book.isbn) || null
          : null;

        const dbBook = await this.prisma.book.upsert({
          where: { link: book.link },
          update: {
            title: book.title,
            normalizedTitle,
            ...(book.author ? { author: book.author } : {}),
            ...(cleanIsbn ? { isbn: cleanIsbn } : {}),
            ...(book.publisher ? { publisher: book.publisher } : {}),
            available: book.available ?? false,
          },
          create: {
            title: book.title,
            normalizedTitle,
            author: book.author ?? null,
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
            query: {
              connect: {
                id: queryId,
              },
            },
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
      } catch (error) {
        this.logger.error(`Failed to save book with link: ${book.link}`, error);
      }
    }

    return savedBooks;
  }
}

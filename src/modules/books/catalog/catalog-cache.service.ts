import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import {
  type FormatType,
  type IBookInfo,
} from '../../common/interfaces/api/book.info';
import { normalizeString } from '../utils/normalizeString';
import { removeSymbolsExceptNumbers } from '../utils/getNumbersFromString';

export interface CachedCatalogEntry extends IBookInfo {
  updatedAt: string;
}

const FORMAT_TITLE_TO_CODE: Record<string, FormatType> = {
  Physical: 1,
  'E-book': 2,
  Audio: 3,
};

@Injectable()
export class CatalogCacheService {
  private readonly logger = new Logger(CatalogCacheService.name);
  private readonly freshTtlSeconds: number;
  private readonly staleTtlSeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
  ) {
    this.freshTtlSeconds =
      Number(process.env.CATALOG_CACHE_TTL_SECONDS) || 6 * 60 * 60;
    this.staleTtlSeconds =
      Number(process.env.CATALOG_STALE_TTL_SECONDS) || 7 * 24 * 60 * 60;
  }

  getFreshTtlSeconds(): number {
    return this.freshTtlSeconds;
  }

  private isFresh(updatedAtIso: string): boolean {
    const updatedMs = new Date(updatedAtIso).getTime();
    if (Number.isNaN(updatedMs)) {
      return false;
    }
    return Date.now() - updatedMs <= this.freshTtlSeconds * 1000;
  }

  private toBookInfo(
    entry: CachedCatalogEntry,
    markAsCachedFallback: boolean,
  ): IBookInfo {
    const book: IBookInfo = {
      title: entry.title,
      author: entry.author,
      price: entry.price,
      link: entry.link,
      store: entry.store,
      available: entry.available,
      format: entry.format,
      isbn: entry.isbn ?? null,
      publisher: entry.publisher ?? null,
    };

    if (markAsCachedFallback) {
      book.isCachedPrice = true;
      book.cachedAt = entry.updatedAt;
    }

    return book;
  }

  private getQueryKey(normalizedQuery: string): string {
    return `catalog:query:${normalizedQuery}`;
  }

  private getIsbnKey(isbn: string): string {
    return `catalog:isbn:${isbn}`;
  }

  async indexBooks(
    books: IBookInfo[],
    query?: string,
    isbn?: string,
  ): Promise<void> {
    if (!books || books.length === 0) {
      return;
    }

    const nowIso = new Date().toISOString();
    const entries: CachedCatalogEntry[] = books
      .filter((b) => Boolean(b.link && b.title))
      .map((b) => ({
        title: b.title,
        author: b.author ?? null,
        price: b.price,
        link: b.link,
        store: b.store,
        available: b.available ?? true,
        format: b.format || 1,
        isbn: b.isbn ? removeSymbolsExceptNumbers(b.isbn) || b.isbn : null,
        publisher: b.publisher ?? null,
        updatedAt: b.cachedAt ?? nowIso,
      }));

    if (entries.length === 0) {
      return;
    }

    try {
      if (query) {
        const normalizedQuery = normalizeString(query);
        const key = this.getQueryKey(normalizedQuery);
        const existing =
          (await this.redisService.getJson<CachedCatalogEntry[]>(key)) || [];
        const merged = this.mergeEntries(existing, entries);
        await this.redisService.setJson(key, merged, this.staleTtlSeconds);
      }

      const isbnGroups = new Map<string, CachedCatalogEntry[]>();
      if (isbn) {
        const clean = removeSymbolsExceptNumbers(isbn);
        if (clean.length >= 10) {
          isbnGroups.set(clean, entries);
        }
      }
      for (const entry of entries) {
        if (entry.isbn) {
          const clean = removeSymbolsExceptNumbers(entry.isbn);
          if (clean.length >= 10) {
            const list = isbnGroups.get(clean) || [];
            list.push(entry);
            isbnGroups.set(clean, list);
          }
        }
      }

      for (const [cleanIsbn, isbnEntries] of isbnGroups.entries()) {
        const key = this.getIsbnKey(cleanIsbn);
        const existing =
          (await this.redisService.getJson<CachedCatalogEntry[]>(key)) || [];
        const merged = this.mergeEntries(existing, isbnEntries);
        await this.redisService.setJson(key, merged, this.staleTtlSeconds);
      }
    } catch (error) {
      this.logger.warn(
        `Failed to update catalog cache index: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private mergeEntries(
    existing: CachedCatalogEntry[],
    incoming: CachedCatalogEntry[],
  ): CachedCatalogEntry[] {
    const byLink = new Map<string, CachedCatalogEntry>();
    for (const item of existing) {
      byLink.set(item.link, item);
    }
    for (const item of incoming) {
      byLink.set(item.link, item);
    }
    return Array.from(byLink.values());
  }

  async findFreshBooks(query: string, isbn?: string): Promise<IBookInfo[]> {
    const all = await this.loadCatalogEntries(query, isbn);
    return all
      .filter((entry) => this.isFresh(entry.updatedAt))
      .map((entry) => this.toBookInfo(entry, false));
  }

  async findFallbackForStores(
    query: string,
    failedStores: string[],
    isbn?: string,
  ): Promise<IBookInfo[]> {
    if (failedStores.length === 0) {
      return [];
    }

    const failedLower = new Set(failedStores.map((s) => s.toLowerCase()));
    const all = await this.loadCatalogEntries(query, isbn);

    return all
      .filter((entry) => this.matchesStoreSet(entry.store, failedLower))
      .map((entry) => this.toBookInfo(entry, !this.isFresh(entry.updatedAt)));
  }

  async findAnyCachedBooks(query: string, isbn?: string): Promise<IBookInfo[]> {
    const all = await this.loadCatalogEntries(query, isbn);
    return all.map((entry) =>
      this.toBookInfo(entry, !this.isFresh(entry.updatedAt)),
    );
  }

  private matchesStoreSet(
    storeName: string,
    failedLower: Set<string>,
  ): boolean {
    const normalized = storeName.toLowerCase();
    if (failedLower.has(normalized)) {
      return true;
    }
    for (const failed of failedLower) {
      if (normalized.includes(failed) || failed.includes(normalized)) {
        return true;
      }
    }
    return false;
  }

  private async loadCatalogEntries(
    query: string,
    isbn?: string,
  ): Promise<CachedCatalogEntry[]> {
    const results: CachedCatalogEntry[] = [];
    const seenLinks = new Set<string>();

    const addEntries = (entries: CachedCatalogEntry[]) => {
      for (const entry of entries) {
        if (entry.link && !seenLinks.has(entry.link)) {
          seenLinks.add(entry.link);
          results.push(entry);
        }
      }
    };

    const cleanIsbn = isbn ? removeSymbolsExceptNumbers(isbn) : '';
    const normalizedQuery = normalizeString(query);

    try {
      if (cleanIsbn.length >= 10) {
        const byIsbn = await this.redisService.getJson<CachedCatalogEntry[]>(
          this.getIsbnKey(cleanIsbn),
        );
        if (byIsbn) {
          addEntries(byIsbn);
        }
      }
      if (normalizedQuery) {
        const byQuery = await this.redisService.getJson<CachedCatalogEntry[]>(
          this.getQueryKey(normalizedQuery),
        );
        if (byQuery) {
          addEntries(byQuery);
        }
      }
    } catch (error) {
      this.logger.warn(
        `Redis catalog lookup failed, falling back to DB: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    try {
      const dbBooks = await this.queryDatabaseCatalog(
        normalizedQuery,
        cleanIsbn,
      );
      addEntries(dbBooks);
    } catch (error) {
      this.logger.warn(
        `DB catalog lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return results;
  }

  private async queryDatabaseCatalog(
    normalizedQuery: string,
    cleanIsbn: string,
  ): Promise<CachedCatalogEntry[]> {
    const orConditions: Record<string, unknown>[] = [];
    if (cleanIsbn.length >= 10) {
      orConditions.push({ isbn: cleanIsbn });
    }
    if (normalizedQuery.length >= 2) {
      orConditions.push({
        normalizedTitle: {
          contains: normalizedQuery,
          mode: 'insensitive',
        },
      });
      orConditions.push({
        title: {
          contains: normalizedQuery,
          mode: 'insensitive',
        },
      });
      orConditions.push({
        query: {
          query: normalizedQuery,
        },
      });
    }

    if (orConditions.length === 0) {
      return [];
    }

    const dbBooks = await this.prisma.book.findMany({
      where: {
        OR: orConditions,
      },
      include: {
        store: true,
        format: true,
        prices: {
          orderBy: { recordedAt: 'desc' },
          take: 1,
        },
      },
      take: 60,
    });

    if (!Array.isArray(dbBooks)) {
      return [];
    }

    return dbBooks.map((book) => {
      const latestPrice = book.prices?.[0];
      const updatedAt = (
        latestPrice?.recordedAt ??
        book.updatedAt ??
        new Date()
      ).toISOString();

      return {
        title: book.title,
        author: book.author ?? null,
        price: latestPrice?.price ?? 0,
        link: book.link,
        store: book.store?.title ?? 'Unknown',
        available: book.available,
        format: FORMAT_TITLE_TO_CODE[book.format?.title ?? 'Physical'] ?? 1,
        isbn: book.isbn ?? null,
        publisher: book.publisher ?? null,
        updatedAt,
      };
    });
  }
}

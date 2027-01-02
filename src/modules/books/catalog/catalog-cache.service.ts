import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import {
  type FormatType,
  type IBookInfo,
} from '../../common/interfaces/api/book.info';
import { normalizeString } from '../utils/normalizeString';
import { normalizeIsbn } from '../utils/isbn.util';
import { sanitizeQueryText } from '../utils/query-normalizer';
import {
  extractCanonicalQuerySpan,
  phoneticSimilarity,
  toPhoneticKey,
} from '../utils/phonetic.util';
import {
  isMerchTitle,
  queryExplicitlyRequestsMerch,
} from '../utils/merch-penalty.util';
import {
  enrichPublishers,
  normalizeOfferPrice,
  normalizePublisherName,
} from '../utils/publisher-enrichment.util';
import { getFreshOfferTtlSeconds } from '../constants/cacheTTL';

export interface CachedCatalogEntry extends IBookInfo {
  updatedAt: string;
}

export interface CatalogCoverageResult {
  fresh: IBookInfo[];
  all: IBookInfo[];
  hasFreshQuerySnapshot: boolean;
}

export interface LocalIsbnLookupResult {
  fresh: IBookInfo[];
  all: IBookInfo[];
  resolvedTitle?: string;
  resolvedAuthor?: string;
}

export interface LocalMatchMetadata {
  isbn?: string;
  title?: string;
  correctedQuery?: string;
  books: IBookInfo[];
}

interface TrgmBookIdRow {
  id: number;
  sim: number;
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
    this.freshTtlSeconds = getFreshOfferTtlSeconds();
    this.staleTtlSeconds =
      Number(process.env.CATALOG_STALE_TTL_SECONDS) || 7 * 24 * 60 * 60;
  }

  getFreshTtlSeconds(): number {
    return getFreshOfferTtlSeconds();
  }

  private isFresh(updatedAtIso: string): boolean {
    const updatedMs = new Date(updatedAtIso).getTime();
    if (Number.isNaN(updatedMs)) {
      return false;
    }
    return Date.now() - updatedMs <= this.getFreshTtlSeconds() * 1000;
  }

  private toBookInfo(
    entry: CachedCatalogEntry,
    markAsCachedFallback: boolean,
  ): IBookInfo {
    const inStock = Boolean(entry.in_stock ?? entry.available);
    const book: IBookInfo = {
      title: entry.title,
      author: entry.author,
      price: normalizeOfferPrice(entry.price),
      link: entry.link,
      store: entry.store,
      available: inStock,
      in_stock: inStock,
      format: entry.format,
      isbn: entry.isbn ?? null,
      publisher: normalizePublisherName(entry.publisher),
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
    const enrichedBooks = enrichPublishers(books);
    const entries: CachedCatalogEntry[] = enrichedBooks
      .filter((b) => Boolean(b.link && b.title))
      .map((b) => ({
        title: b.title,
        author: b.author ?? null,
        price: normalizeOfferPrice(b.price),
        link: b.link,
        store: b.store,
        available: b.available ?? true,
        in_stock: b.in_stock ?? b.available ?? true,
        format: b.format || 1,
        isbn: normalizeIsbn(b.isbn),
        publisher: normalizePublisherName(b.publisher),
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
      const cleanRootIsbn = normalizeIsbn(isbn);
      if (cleanRootIsbn) {
        isbnGroups.set(cleanRootIsbn, [...entries]);
      }
      for (const entry of entries) {
        const clean = normalizeIsbn(entry.isbn);
        if (clean) {
          const list = isbnGroups.get(clean) || [];
          list.push(entry);
          isbnGroups.set(clean, list);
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
      const prev = byLink.get(item.link);
      byLink.set(item.link, {
        ...item,
        isbn: normalizeIsbn(item.isbn) ?? normalizeIsbn(prev?.isbn) ?? null,
        publisher:
          normalizePublisherName(item.publisher) ??
          normalizePublisherName(prev?.publisher) ??
          null,
        author: item.author || prev?.author || null,
      });
    }

    const merged = Array.from(byLink.values());
    const publisherByIsbn = new Map<string, string>();
    for (const entry of merged) {
      const cleanIsbn = normalizeIsbn(entry.isbn);
      const cleanPub = normalizePublisherName(entry.publisher);
      if (cleanIsbn && cleanPub && !publisherByIsbn.has(cleanIsbn)) {
        publisherByIsbn.set(cleanIsbn, cleanPub);
      }
    }

    return merged.map((entry) => {
      if (entry.publisher) return entry;
      const cleanIsbn = normalizeIsbn(entry.isbn);
      if (cleanIsbn && publisherByIsbn.has(cleanIsbn)) {
        return { ...entry, publisher: publisherByIsbn.get(cleanIsbn) ?? null };
      }
      return entry;
    });
  }

  /**
   * Local-first ISBN lookup checking Redis ISBN cache and PostgreSQL Book.isbn index
   * before any external provider (including Yakaboo) is called.
   */
  async findBooksByIsbn(isbn: string): Promise<LocalIsbnLookupResult> {
    const cleanIsbn = normalizeIsbn(isbn);
    if (!cleanIsbn) {
      return { fresh: [], all: [] };
    }

    const entries: CachedCatalogEntry[] = [];
    const seenLinks = new Set<string>();
    const addEntries = (list: CachedCatalogEntry[]) => {
      for (const item of list) {
        if (item.link && !seenLinks.has(item.link)) {
          seenLinks.add(item.link);
          entries.push(item);
        }
      }
    };

    try {
      const redisMatches = await this.redisService.getJson<
        CachedCatalogEntry[]
      >(this.getIsbnKey(cleanIsbn));
      if (redisMatches) {
        addEntries(redisMatches);
      }
    } catch (error) {
      this.logger.warn(
        `Redis ISBN lookup failed, continuing with DB: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    try {
      const dbBooks = await this.prisma.book.findMany({
        where: { isbn: cleanIsbn },
        include: {
          store: true,
          format: true,
          prices: {
            orderBy: { recordedAt: 'desc' },
            take: 1,
          },
        },
        take: 40,
      });

      if (Array.isArray(dbBooks) && dbBooks.length > 0) {
        addEntries(this.mapDbBooksToEntries(dbBooks));
      }
    } catch (error) {
      this.logger.warn(
        `DB ISBN lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const fresh = entries
      .filter((entry) => this.isFresh(entry.updatedAt))
      .map((entry) => this.toBookInfo(entry, false));
    const all = entries.map((entry) =>
      this.toBookInfo(entry, !this.isFresh(entry.updatedAt)),
    );
    const resolvedTitle = all.find((book) =>
      Boolean(book.title?.trim()),
    )?.title;
    const resolvedAuthor =
      all.find((book) => Boolean(book.author && book.author.trim()))?.author ??
      undefined;

    return { fresh, all, resolvedTitle, resolvedAuthor };
  }

  /**
   * Resolves local DB metadata (ISBN + canonical title + cached books) for a title/author search
   * using exact, normalized, phonetic, and pg_trgm similarity matching.
   */
  async findLocalMatchMetadata(
    query: string,
    author?: string,
  ): Promise<LocalMatchMetadata> {
    if (!query || query.trim().length < 2) {
      return { books: [] };
    }

    const entries = await this.loadCatalogEntries(query);
    if (entries.length === 0) {
      return { books: [] };
    }

    const queryPhonetic = toPhoneticKey(query);
    const shortStopParticles = new Set(['a', 'v', 'u', 'i', 'z', 'ta']);
    const queryPhonTokens = queryPhonetic
      .split(/\s+/)
      .filter((token) => token.length >= 2);
    const substantiveQueryTokens = queryPhonTokens.filter(
      (token) => token.length >= 3 && !shortStopParticles.has(token),
    );
    const effectiveQueryTokens =
      substantiveQueryTokens.length >= 3
        ? substantiveQueryTokens
        : queryPhonTokens;

    const authorPhonetic = author ? toPhoneticKey(author) : '';
    const authorTokens = authorPhonetic
      .split(/\s+/)
      .filter((token) => token.length >= 3);

    const allowMerch = queryExplicitlyRequestsMerch(query);

    const scored = entries
      .map((entry) => {
        const titleSim = phoneticSimilarity(query, entry.title);
        const titlePhon = toPhoneticKey(entry.title);
        let score = titleSim;

        if (titlePhon && queryPhonetic) {
          if (titlePhon === queryPhonetic) {
            score = 1.0;
          } else if (
            queryPhonetic.length >= 4 &&
            (titlePhon.includes(queryPhonetic) ||
              (titlePhon.length >= 4 && queryPhonetic.includes(titlePhon)))
          ) {
            score = Math.max(score, 0.88);
          } else if (effectiveQueryTokens.length >= 3) {
            const titleTokens = titlePhon.split(/\s+/).filter(Boolean);
            const matchedCount = effectiveQueryTokens.filter((qt) =>
              titleTokens.some(
                (tt) =>
                  tt === qt ||
                  (qt.length >= 4 && tt.includes(qt)) ||
                  phoneticSimilarity(qt, tt) >= 0.8,
              ),
            ).length;
            const coverage = matchedCount / effectiveQueryTokens.length;
            if (coverage >= 0.8) {
              score = Math.max(score, 0.72 + coverage * 0.18);
            }
          }
        }

        if (authorTokens.length > 0 && entry.author) {
          const entryAuthorPhon = toPhoneticKey(entry.author);
          const matchesAuthor = authorTokens.some(
            (token) =>
              entryAuthorPhon.includes(token) ||
              phoneticSimilarity(token, entryAuthorPhon) >= 0.65,
          );
          if (matchesAuthor) {
            score += 0.2;
          } else if (score < 0.85) {
            score -= 0.25;
          }
        }

        const isMerch = !allowMerch && isMerchTitle(entry.title);
        if (isMerch) {
          score -= 0.35;
        }

        return { entry, score, isMerch };
      })
      .filter(
        (item) => item.score >= 0.62 || (item.isMerch && item.score >= 0.4),
      )
      .sort((a, b) => {
        if (a.isMerch !== b.isMerch) {
          return a.isMerch ? 1 : -1;
        }
        return b.score - a.score;
      });

    if (scored.length === 0) {
      return { books: [] };
    }

    const matchedBooks = scored.map(({ entry }) =>
      this.toBookInfo(entry, !this.isFresh(entry.updatedAt)),
    );
    const primaryNonMerch =
      scored.find((item) => !item.isMerch)?.entry ?? scored[0].entry;
    const isbn =
      scored
        .filter((item) => !item.isMerch)
        .map((item) => normalizeIsbn(item.entry.isbn))
        .find((val): val is string => Boolean(val)) ??
      matchedBooks
        .map((book) => normalizeIsbn(book.isbn))
        .find((val): val is string => Boolean(val)) ??
      undefined;
    const title = primaryNonMerch.title;
    const correctedQuery =
      extractCanonicalQuerySpan(query, primaryNonMerch.title) ?? undefined;

    return { isbn, title, correctedQuery, books: matchedBooks };
  }

  /**
   * Loads local DB books written by a specific author (used for author-only queries).
   * Matches via BookAuthor join links, canonical author name, phonetic author, and surname tokens.
   */
  async findBooksByAuthor(
    authorName: string,
    authorId?: number,
  ): Promise<IBookInfo[]> {
    const phoneticAuthor = toPhoneticKey(authorName);
    if (!phoneticAuthor || phoneticAuthor.length < 3) {
      return [];
    }

    const orConditions: Array<Record<string, unknown>> = [
      { author: { contains: authorName, mode: 'insensitive' } },
      { phoneticAuthor: { contains: phoneticAuthor } },
    ];

    if (typeof authorId === 'number' && authorId > 0) {
      orConditions.push({
        bookAuthors: {
          some: { authorId },
        },
      });
    }

    // Add surname / significant token fallbacks (e.g. "Жадан" from "Сергій Жадан")
    const rawTokens = authorName
      .split(/\s+/)
      .map((t) => t.replace(/[^\p{L}\p{N}ʼ'’-]+/gu, '').trim())
      .filter((t) => t.length >= 4);

    // Prefer the last token (surname) when multiple tokens are present
    const surnameCandidates =
      rawTokens.length >= 2 ? [rawTokens[rawTokens.length - 1]] : rawTokens;

    for (const token of surnameCandidates) {
      orConditions.push({
        author: { contains: token, mode: 'insensitive' },
      });
      const tokenPhonetic = toPhoneticKey(token);
      if (tokenPhonetic.length >= 4) {
        orConditions.push({
          phoneticAuthor: { contains: tokenPhonetic },
        });
      }
    }

    try {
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
        orderBy: { updatedAt: 'desc' },
        take: 60,
      });

      if (!Array.isArray(dbBooks) || dbBooks.length === 0) {
        return [];
      }

      return this.mapDbBooksToEntries(dbBooks).map((entry) =>
        this.toBookInfo(entry, !this.isFresh(entry.updatedAt)),
      );
    } catch (error) {
      this.logger.warn(
        `DB author books lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  async findCatalogCoverage(
    query: string,
    isbn?: string,
  ): Promise<CatalogCoverageResult> {
    const { entries, hasFreshQuerySnapshot } =
      await this.loadCatalogEntriesWithMeta(query, isbn);
    const fresh = entries
      .filter((entry) => this.isFresh(entry.updatedAt))
      .map((entry) => this.toBookInfo(entry, false));
    const all = entries.map((entry) =>
      this.toBookInfo(entry, !this.isFresh(entry.updatedAt)),
    );
    return { fresh, all, hasFreshQuerySnapshot };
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
    const { entries } = await this.loadCatalogEntriesWithMeta(query, isbn);
    return entries;
  }

  private async loadCatalogEntriesWithMeta(
    query: string,
    isbn?: string,
  ): Promise<{
    entries: CachedCatalogEntry[];
    hasFreshQuerySnapshot: boolean;
  }> {
    const results: CachedCatalogEntry[] = [];
    const seenLinks = new Set<string>();
    let hasFreshQuerySnapshot = false;

    const addEntries = (entries: CachedCatalogEntry[]) => {
      for (const entry of entries) {
        if (entry.link && !seenLinks.has(entry.link)) {
          seenLinks.add(entry.link);
          results.push(entry);
        }
      }
    };

    const cleanIsbn = normalizeIsbn(isbn) ?? '';
    const cleanQuery = sanitizeQueryText(query);
    const normalizedQuery = normalizeString(cleanQuery || query);
    const phoneticQuery = toPhoneticKey(cleanQuery || query);

    try {
      if (cleanIsbn) {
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
        if (byQuery && byQuery.length > 0) {
          addEntries(byQuery);
          hasFreshQuerySnapshot = byQuery.some((entry) =>
            this.isFresh(entry.updatedAt),
          );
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
        phoneticQuery,
        cleanQuery,
      );
      addEntries(dbBooks);
    } catch (error) {
      this.logger.warn(
        `DB catalog lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return { entries: results, hasFreshQuerySnapshot };
  }

  private mapDbBooksToEntries(
    dbBooks: Array<{
      title: string;
      author: string | null;
      link: string;
      available: boolean;
      isbn: string | null;
      publisher: string | null;
      updatedAt: Date;
      store?: { title: string } | null;
      format?: { title: string } | null;
      prices?: Array<{ price: number; recordedAt: Date }>;
    }>,
  ): CachedCatalogEntry[] {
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
        price: normalizeOfferPrice(latestPrice?.price),
        link: book.link,
        store: book.store?.title ?? 'Unknown',
        available: book.available,
        in_stock: book.available,
        format: FORMAT_TITLE_TO_CODE[book.format?.title ?? 'Physical'] ?? 1,
        isbn: book.isbn ?? null,
        publisher: normalizePublisherName(book.publisher),
        updatedAt,
      };
    });
  }

  private escapeLikePattern(value: string): string {
    return value.replace(/[\\%_]/g, (match) => `\\${match}`);
  }

  private async queryDatabaseCatalog(
    normalizedQuery: string,
    cleanIsbn: string,
    phoneticQuery: string,
    cleanQuery = '',
  ): Promise<CachedCatalogEntry[]> {
    const orConditions: Record<string, unknown>[] = [];
    if (cleanIsbn) {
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
    if (cleanQuery.length >= 2 && cleanQuery !== normalizedQuery) {
      orConditions.push({
        title: {
          contains: cleanQuery,
          mode: 'insensitive',
        },
      });
      orConditions.push({
        normalizedTitle: {
          contains: cleanQuery,
          mode: 'insensitive',
        },
      });
      orConditions.push({
        query: {
          query: cleanQuery,
        },
      });
    }
    if (phoneticQuery.length >= 3) {
      orConditions.push({
        phoneticTitle: {
          contains: phoneticQuery,
        },
      });
    }

    const entries: CachedCatalogEntry[] = [];
    const seenLinks = new Set<string>();
    const addEntries = (list: CachedCatalogEntry[]) => {
      for (const item of list) {
        if (item.link && !seenLinks.has(item.link)) {
          seenLinks.add(item.link);
          entries.push(item);
        }
      }
    };

    if (orConditions.length > 0) {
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

      if (Array.isArray(dbBooks) && dbBooks.length > 0) {
        addEntries(this.mapDbBooksToEntries(dbBooks));
      }
    }

    // Phonetic, trigram, and punctuation-stripped similarity lookup via pg_trgm (parameterized Prisma.sql)
    if (
      phoneticQuery.length >= 3 ||
      normalizedQuery.length >= 3 ||
      cleanQuery.length >= 3
    ) {
      try {
        const phoneticLike =
          phoneticQuery.length >= 3
            ? `%${this.escapeLikePattern(phoneticQuery)}%`
            : '';
        const cleanLike =
          cleanQuery.length >= 3
            ? `%${this.escapeLikePattern(cleanQuery)}%`
            : '';

        const rows = await this.prisma.$queryRaw<TrgmBookIdRow[]>(Prisma.sql`
          SELECT
            "id",
            GREATEST(
              COALESCE(similarity("phoneticTitle", ${phoneticQuery}), 0),
              COALESCE(similarity("normalizedTitle", ${normalizedQuery}), 0),
              COALESCE(
                similarity(
                  TRIM(REGEXP_REPLACE(REGEXP_REPLACE(LOWER("title"), '[.,;:!?()[\]{}«»"“”„—–\-]+', ' ', 'g'), '\s+', ' ', 'g')),
                  ${cleanQuery}
                ),
                0
              )
            ) AS sim
          FROM "Book"
          WHERE (
              "phoneticTitle" IS NOT NULL
              AND (
                similarity("phoneticTitle", ${phoneticQuery}) >= 0.45
                OR (${phoneticLike} <> '' AND "phoneticTitle" LIKE ${phoneticLike} ESCAPE '\')
              )
            )
            OR ("normalizedTitle" IS NOT NULL AND similarity("normalizedTitle", ${normalizedQuery}) >= 0.45)
            OR (
              ${cleanLike} <> ''
              AND (
                TRIM(REGEXP_REPLACE(REGEXP_REPLACE(LOWER("title"), '[.,;:!?()[\]{}«»"“”„—–\-]+', ' ', 'g'), '\s+', ' ', 'g')) LIKE ${cleanLike} ESCAPE '\'
                OR similarity(
                  TRIM(REGEXP_REPLACE(REGEXP_REPLACE(LOWER("title"), '[.,;:!?()[\]{}«»"“”„—–\-]+', ' ', 'g'), '\s+', ' ', 'g')),
                  ${cleanQuery}
                ) >= 0.45
              )
            )
          ORDER BY sim DESC
          LIMIT 60
        `);

        const matchedIds = Array.isArray(rows)
          ? rows
              .map((row) => Number(row.id))
              .filter((id) => Number.isInteger(id) && id > 0)
          : [];

        if (matchedIds.length > 0) {
          const trgmBooks = await this.prisma.book.findMany({
            where: { id: { in: matchedIds } },
            include: {
              store: true,
              format: true,
              prices: {
                orderBy: { recordedAt: 'desc' },
                take: 1,
              },
            },
          });

          if (Array.isArray(trgmBooks) && trgmBooks.length > 0) {
            addEntries(this.mapDbBooksToEntries(trgmBooks));
          }
        }
      } catch (error) {
        this.logger.warn(
          `Trigram DB catalog lookup skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return entries;
  }
}

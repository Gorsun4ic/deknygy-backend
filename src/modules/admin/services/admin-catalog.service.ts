import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { BooksRepository } from '../../books/books.repository';
import { BooksService } from '../../books/books.service';
import { normalizeAuthorText } from '../../books/catalog/author-catalog.service';
import { CatalogCacheService } from '../../books/catalog/catalog-cache.service';
import { API_TIMEOUT } from '../../books/constants/api-timeout';
import { type ApiCall } from '../../books/interfaces/services.type';
import { fuzzyMatching } from '../../books/lib/fuzzy-filtering/fuzzyMatching';
import { StoreCircuitBreakerService } from '../../books/resilience/circuit-breaker.service';
import { normalizeIsbn } from '../../books/utils/isbn.util';
import { normalizeString } from '../../books/utils/normalizeString';
import { matchBooksPhonetically } from '../../books/utils/phonetic-matching.util';
import { toPhoneticKey } from '../../books/utils/phonetic.util';
import { type IBookInfo } from '../../common/interfaces/api/book.info';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import {
  runAuthorBackfill,
  type AuthorBackfillPhase,
  type AuthorBackfillStats,
  type BackfillPrismaClient,
} from '../../../scripts/backfill-authors';

export type CatalogSearchType = 'all' | 'books' | 'authors';
export type CatalogBookFilter =
  'all' | 'missing_isbn' | 'stale' | 'price_outlier';

export interface CatalogSearchParams {
  q: string;
  type: CatalogSearchType;
  filter: CatalogBookFilter;
  page: number;
  limit: number;
}

export interface CatalogAuthorRef {
  id: string;
  name: string;
}

export interface CatalogBookSummary {
  id: string;
  title: string;
  isbn: string | null;
  authors: CatalogAuthorRef[];
  min_price: number | null;
  offers_count: number;
  updated_at: string;
}

export interface CatalogAuthorSummary {
  id: string;
  name: string;
  aliases: string[];
  books_count: number;
}

export interface CatalogSearchResponse {
  page: number;
  limit: number;
  books: {
    total: number;
    items: CatalogBookSummary[];
  };
  authors: {
    total: number;
    items: CatalogAuthorSummary[];
  };
}

export interface CatalogBookOffer {
  store_name: string;
  price: number;
  currency: string;
  in_stock: boolean;
  url: string;
  updated_at: string;
}

export interface CatalogBookDetailResponse {
  id: string;
  title: string;
  isbn: string | null;
  authors: CatalogAuthorRef[];
  updated_at: string;
  offers: CatalogBookOffer[];
}

export interface CatalogRefreshStoreSummary {
  store_name: string;
  status: 'updated' | 'not_found' | 'error';
  error: string | null;
}

export interface CatalogBookRefreshResponse extends CatalogBookDetailResponse {
  refresh_summary: CatalogRefreshStoreSummary[];
}

export interface CatalogAuthorAliasItem {
  id: string;
  alias: string;
}

export type AuthorDirectorySort = 'books_count' | 'name' | 'created_at';

export interface AuthorDirectoryParams {
  q: string;
  page: number;
  limit: number;
  sort: AuthorDirectorySort;
}

export interface AuthorDirectoryItem {
  id: string;
  name: string;
  aliases: string[];
  books_count: number;
  created_at: string;
}

export interface AuthorDirectoryResponse {
  page: number;
  limit: number;
  total: number;
  items: AuthorDirectoryItem[];
}

export interface CatalogAuthorBookItem {
  id: string;
  title: string;
  isbn: string | null;
  min_price: number | null;
  offers_count: number;
  updated_at: string;
}

export interface CatalogAuthorDetailResponse {
  id: string;
  name: string;
  aliases: CatalogAuthorAliasItem[];
  books_count: number;
  books: {
    page: number;
    limit: number;
    total: number;
    items: CatalogAuthorBookItem[];
  };
}

export interface CatalogAuthorAliasesUpdateResponse {
  id: string;
  name: string;
  aliases: CatalogAuthorAliasItem[];
}

export interface CatalogAuthorMergeResponse {
  ok: true;
  target_author_id: string;
  moved_books_count: number;
}

export type CacheClearScope = 'search' | 'catalog' | 'all';
export type BackfillJobStatus = 'idle' | 'running' | 'completed' | 'failed';

export interface AuthorBackfillJobState {
  job_id: string | null;
  status: BackfillJobStatus;
  already_running?: boolean;
  phase: AuthorBackfillPhase | 'idle';
  include_search_logs: boolean;
  clear_cache: boolean;
  started_at: string | null;
  finished_at: string | null;
  cache_keys_cleared: number;
  error: string | null;
  stats: AuthorBackfillStats;
}

export interface AuthorBackfillCatalogCounts {
  total_books: number;
  books_with_author: number;
  total_authors: number;
  total_aliases: number;
  total_book_author_links: number;
}

export interface AuthorBackfillStatusResponse extends AuthorBackfillJobState {
  catalog_counts: AuthorBackfillCatalogCounts;
}

export interface AdminCacheClearResponse {
  ok: true;
  scope: CacheClearScope;
  keys_cleared: number;
}

interface HydratableBookRow {
  id: number;
  title: string;
  normalizedTitle: string | null;
  author: string | null;
  phoneticAuthor: string | null;
  isbn: string | null;
  link: string;
  available: boolean;
  updatedAt: Date;
  store: { title: string } | null;
  prices: Array<{ price: number; recordedAt: Date }>;
  bookAuthors: Array<{
    authorId: number;
    author: { id: number; canonicalName: string };
  }>;
}

interface IdRow {
  id: number | bigint;
}

interface CountRow {
  total: number | bigint | string;
}

const DEFAULT_PRICE_OUTLIER_MAX = 10000;
const DEFAULT_STALE_HOURS = 24;
const DEFAULT_SEARCH_LIMIT = 30;
const DEFAULT_AUTHOR_BOOKS_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_PAGE = 10000;
const MAX_QUERY_LENGTH = 200;
const MAX_ALIAS_LENGTH = 200;
const DEFAULT_CURRENCY = 'UAH';

const VALID_SEARCH_TYPES = new Set<CatalogSearchType>([
  'all',
  'books',
  'authors',
]);

const VALID_BOOK_FILTERS = new Set<CatalogBookFilter>([
  'all',
  'missing_isbn',
  'stale',
  'price_outlier',
]);

const VALID_AUTHOR_SORTS = new Set<AuthorDirectorySort>([
  'books_count',
  'name',
  'created_at',
]);

const CACHE_SCOPE_PREFIXES: Record<CacheClearScope, string[]> = {
  search: ['search:'],
  catalog: ['catalog:'],
  all: ['search:', 'catalog:'],
};

function createEmptyBackfillStats(): AuthorBackfillStats {
  return {
    search_logs_scanned: 0,
    books_recovered_from_logs: 0,
    books_scanned: 0,
    books_updated: 0,
    authors_created: 0,
    aliases_created: 0,
    links_created: 0,
  };
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function toCountNumber(value: unknown): number {
  if (typeof value === 'bigint') {
    return Number(value);
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function cleanOptionalIsbn(isbn: string | null | undefined): string | null {
  if (!isbn) return null;
  const trimmed = isbn.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeBookLink(link: string | null | undefined): string {
  return (link ?? '').trim().replace(/\/+$/, '').toLowerCase();
}

function getLatestOfferTimestamp(row: {
  updatedAt: Date;
  prices?: Array<{ recordedAt: Date }>;
}): Date {
  const priceDate = row.prices?.[0]?.recordedAt;
  if (priceDate && priceDate.getTime() > row.updatedAt.getTime()) {
    return priceDate;
  }
  return priceDate ?? row.updatedAt;
}

function computeMinPrice(offers: CatalogBookOffer[]): number | null {
  if (offers.length === 0) {
    return null;
  }
  const positivePrices = offers
    .map((o) => o.price)
    .filter((p) => Number.isFinite(p) && p > 0);
  if (positivePrices.length > 0) {
    return Math.min(...positivePrices);
  }
  const finitePrices = offers
    .map((o) => o.price)
    .filter((p) => Number.isFinite(p));
  return finitePrices.length > 0 ? Math.min(...finitePrices) : null;
}

function sortOffers(offers: CatalogBookOffer[]): CatalogBookOffer[] {
  return [...offers].sort((a, b) => {
    if (a.in_stock !== b.in_stock) {
      return a.in_stock ? -1 : 1;
    }
    const aPos = a.price > 0;
    const bPos = b.price > 0;
    if (aPos !== bPos) {
      return aPos ? -1 : 1;
    }
    if (a.price !== b.price) {
      return a.price - b.price;
    }
    return b.updated_at.localeCompare(a.updated_at);
  });
}

function isCompatibleSibling(
  primary: HydratableBookRow,
  candidate: HydratableBookRow,
): boolean {
  if (primary.id === candidate.id) {
    return true;
  }

  const primaryIsbn = cleanOptionalIsbn(primary.isbn);
  const candidateIsbn = cleanOptionalIsbn(candidate.isbn);
  if (primaryIsbn && candidateIsbn) {
    return primaryIsbn.toUpperCase() === candidateIsbn.toUpperCase();
  }

  const primaryNorm = primary.normalizedTitle?.trim().toLowerCase();
  const candidateNorm = candidate.normalizedTitle?.trim().toLowerCase();
  if (!primaryNorm || !candidateNorm || primaryNorm !== candidateNorm) {
    return false;
  }

  const primaryAuthorIds = new Set(
    primary.bookAuthors.map((ba) => ba.authorId),
  );
  if (
    primaryAuthorIds.size > 0 &&
    candidate.bookAuthors.some((ba) => primaryAuthorIds.has(ba.authorId))
  ) {
    return true;
  }

  if (
    primary.phoneticAuthor &&
    candidate.phoneticAuthor &&
    primary.phoneticAuthor === candidate.phoneticAuthor
  ) {
    return true;
  }

  return !primary.phoneticAuthor && !candidate.phoneticAuthor;
}

function rowToOffer(row: HydratableBookRow): CatalogBookOffer {
  const latestPrice = row.prices?.[0];
  const timestamp = getLatestOfferTimestamp(row);
  return {
    store_name: row.store?.title ?? 'Unknown',
    price: latestPrice?.price ?? 0,
    currency: DEFAULT_CURRENCY,
    in_stock: Boolean(row.available),
    url: row.link,
    updated_at: timestamp.toISOString(),
  };
}

function collectAuthorsForGroup(
  primary: HydratableBookRow,
  siblings: HydratableBookRow[],
): CatalogAuthorRef[] {
  const seen = new Map<number, string>();
  for (const link of primary.bookAuthors) {
    if (link.author) {
      seen.set(link.author.id, link.author.canonicalName);
    }
  }
  if (seen.size === 0) {
    for (const sibling of siblings) {
      for (const link of sibling.bookAuthors) {
        if (link.author) {
          seen.set(link.author.id, link.author.canonicalName);
        }
      }
    }
  }
  return Array.from(seen.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([id, name]) => ({ id: String(id), name }));
}

function hasSearchByIsbn(
  service: ApiCall['service'],
): service is ApiCall['service'] & {
  searchByIsbn: (isbn: string) => Promise<IBookInfo[]>;
} {
  return (
    typeof (service as { searchByIsbn?: unknown }).searchByIsbn === 'function'
  );
}

@Injectable()
export class AdminCatalogService {
  private readonly logger = new Logger(AdminCatalogService.name);
  private backfillJob: AuthorBackfillJobState | null = null;
  private activeBackfillPromise: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    @Optional() private readonly booksService?: BooksService,
    @Optional() private readonly booksRepository?: BooksRepository,
    @Optional() private readonly catalogCache?: CatalogCacheService,
    @Optional() private readonly circuitBreaker?: StoreCircuitBreakerService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  getPriceOutlierMax(): number {
    const raw =
      this.configService.get<string>('CATALOG_PRICE_OUTLIER_MAX') ??
      process.env.CATALOG_PRICE_OUTLIER_MAX;
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
    return DEFAULT_PRICE_OUTLIER_MAX;
  }

  getStaleHours(): number {
    const raw =
      this.configService.get<string>('CATALOG_STALE_HOURS') ??
      process.env.CATALOG_STALE_HOURS;
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
    return DEFAULT_STALE_HOURS;
  }

  parsePositiveIntId(raw: unknown, fieldName: string): number {
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      throw new BadRequestException(
        `Invalid "${fieldName}": must be a positive integer`,
      );
    }
    const str = String(raw).trim();
    if (!/^\d+$/.test(str)) {
      throw new BadRequestException(
        `Invalid "${fieldName}": must be a positive integer`,
      );
    }
    const num = Number(str);
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw new BadRequestException(
        `Invalid "${fieldName}": must be a positive integer`,
      );
    }
    return num;
  }

  parsePagination(
    params: { page?: string; limit?: string },
    defaultLimit: number,
  ): { page: number; limit: number } {
    let page = 1;
    if (params.page !== undefined && params.page !== '') {
      if (!/^\d+$/.test(params.page.trim())) {
        throw new BadRequestException(
          'Parameter "page" must be a positive integer',
        );
      }
      page = Number(params.page.trim());
      if (!Number.isSafeInteger(page) || page < 1 || page > MAX_PAGE) {
        throw new BadRequestException(
          `Parameter "page" must be between 1 and ${MAX_PAGE}`,
        );
      }
    }

    let limit = defaultLimit;
    if (params.limit !== undefined && params.limit !== '') {
      if (!/^\d+$/.test(params.limit.trim())) {
        throw new BadRequestException(
          'Parameter "limit" must be a positive integer',
        );
      }
      limit = Number(params.limit.trim());
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw new BadRequestException(
          `Parameter "limit" must be between 1 and ${MAX_LIMIT}`,
        );
      }
    }

    return { page, limit };
  }

  parseSearchQuery(params: {
    q?: string;
    type?: string;
    filter?: string;
    page?: string;
    limit?: string;
  }): CatalogSearchParams {
    const q = typeof params.q === 'string' ? params.q.trim() : '';
    if (q.length > MAX_QUERY_LENGTH) {
      throw new BadRequestException(
        `Parameter "q" must be at most ${MAX_QUERY_LENGTH} characters`,
      );
    }

    const rawType = (params.type ?? 'all').trim().toLowerCase();
    if (!VALID_SEARCH_TYPES.has(rawType as CatalogSearchType)) {
      throw new BadRequestException(
        'Invalid "type". Expected one of: all, books, authors',
      );
    }

    const rawFilter = (params.filter ?? 'all').trim().toLowerCase();
    if (!VALID_BOOK_FILTERS.has(rawFilter as CatalogBookFilter)) {
      throw new BadRequestException(
        'Invalid "filter". Expected one of: all, missing_isbn, stale, price_outlier',
      );
    }

    const { page, limit } = this.parsePagination(
      { page: params.page, limit: params.limit },
      DEFAULT_SEARCH_LIMIT,
    );

    return {
      q,
      type: rawType as CatalogSearchType,
      filter: rawFilter as CatalogBookFilter,
      page,
      limit,
    };
  }

  parseAuthorDetailQuery(params: { page?: string; limit?: string }): {
    page: number;
    limit: number;
  } {
    return this.parsePagination(params, DEFAULT_AUTHOR_BOOKS_LIMIT);
  }

  parseAuthorDirectoryQuery(params: {
    q?: string;
    page?: string;
    limit?: string;
    sort?: string;
  }): AuthorDirectoryParams {
    const q = typeof params.q === 'string' ? params.q.trim() : '';
    if (q.length > MAX_QUERY_LENGTH) {
      throw new BadRequestException(
        `Parameter "q" must be at most ${MAX_QUERY_LENGTH} characters`,
      );
    }

    const rawSort = (params.sort ?? 'books_count').trim().toLowerCase();
    if (!VALID_AUTHOR_SORTS.has(rawSort as AuthorDirectorySort)) {
      throw new BadRequestException(
        'Invalid "sort". Expected one of: books_count, name, created_at',
      );
    }

    const { page, limit } = this.parsePagination(
      { page: params.page, limit: params.limit },
      DEFAULT_SEARCH_LIMIT,
    );

    return {
      q,
      page,
      limit,
      sort: rawSort as AuthorDirectorySort,
    };
  }

  private buildAuthorDirectoryOrderBy(sort: AuthorDirectorySort): Prisma.Sql {
    switch (sort) {
      case 'name':
        return Prisma.sql`ORDER BY a."normalizedName" ASC, a."id" ASC`;
      case 'created_at':
        return Prisma.sql`ORDER BY a."createdAt" DESC, a."id" DESC`;
      case 'books_count':
      default:
        return Prisma.sql`ORDER BY COUNT(ba."bookId") DESC, a."normalizedName" ASC, a."id" ASC`;
    }
  }

  private async runAuthorDirectorySql(
    params: AuthorDirectoryParams,
    useTrgm: boolean,
  ): Promise<{ total: number; ids: number[] }> {
    const whereClause = this.buildAuthorSearchWhereClause(params.q, useTrgm);
    const orderByClause = this.buildAuthorDirectoryOrderBy(params.sort);
    const offset = (params.page - 1) * params.limit;

    const [countRows, idRows] = await Promise.all([
      this.prisma.$queryRaw<CountRow[]>(Prisma.sql`
        SELECT COUNT(*)::bigint AS total
        FROM "Author" a
        ${whereClause}
      `),
      this.prisma.$queryRaw<IdRow[]>(Prisma.sql`
        SELECT a."id"
        FROM "Author" a
        LEFT JOIN "BookAuthor" ba ON ba."authorId" = a."id"
        ${whereClause}
        GROUP BY a."id"
        ${orderByClause}
        LIMIT ${params.limit}
        OFFSET ${offset}
      `),
    ]);

    const total = toCountNumber(countRows?.[0]?.total ?? 0);
    const ids = Array.isArray(idRows)
      ? idRows
          .map((row) => Number(row.id))
          .filter((id) => Number.isSafeInteger(id) && id > 0)
      : [];

    return { total, ids };
  }

  async listAuthorsDirectory(
    params: AuthorDirectoryParams,
  ): Promise<AuthorDirectoryResponse> {
    const shouldTryTrgm = params.q.length >= 3;
    let total = 0;
    let ids: number[] = [];

    if (shouldTryTrgm) {
      try {
        const res = await this.runAuthorDirectorySql(params, true);
        total = res.total;
        ids = res.ids;
      } catch (error) {
        this.logger.warn(
          `Authors directory pg_trgm search fell back to ILIKE: ${error instanceof Error ? error.message : String(error)}`,
        );
        const res = await this.runAuthorDirectorySql(params, false);
        total = res.total;
        ids = res.ids;
      }
    } else {
      const res = await this.runAuthorDirectorySql(params, false);
      total = res.total;
      ids = res.ids;
    }

    if (ids.length === 0) {
      return {
        page: params.page,
        limit: params.limit,
        total,
        items: [],
      };
    }

    const rows = await this.prisma.author.findMany({
      where: { id: { in: ids } },
      include: {
        aliases: {
          orderBy: { id: 'asc' },
        },
        _count: {
          select: { bookAuthors: true },
        },
      },
    });

    const byId = new Map(rows.map((a) => [a.id, a]));
    const items: AuthorDirectoryItem[] = [];

    for (const id of ids) {
      const author = byId.get(id);
      if (!author) continue;
      items.push({
        id: String(author.id),
        name: author.canonicalName,
        aliases: author.aliases.map((al) => al.alias),
        books_count: author._count?.bookAuthors ?? 0,
        created_at: author.createdAt.toISOString(),
      });
    }

    return {
      page: params.page,
      limit: params.limit,
      total,
      items,
    };
  }

  async searchCatalog(
    params: CatalogSearchParams,
    now: Date = new Date(),
  ): Promise<CatalogSearchResponse> {
    const includeBooks = params.type === 'all' || params.type === 'books';
    const includeAuthors = params.type === 'all' || params.type === 'authors';

    const [books, authors] = await Promise.all([
      includeBooks
        ? this.searchBooks(params, now)
        : Promise.resolve({ total: 0, items: [] as CatalogBookSummary[] }),
      includeAuthors
        ? this.searchAuthors(params)
        : Promise.resolve({ total: 0, items: [] as CatalogAuthorSummary[] }),
    ]);

    return {
      page: params.page,
      limit: params.limit,
      books,
      authors,
    };
  }

  private buildBookSearchWhereClause(
    params: CatalogSearchParams,
    now: Date,
    useTrgm: boolean,
  ): Prisma.Sql {
    const conditions: Prisma.Sql[] = [];

    if (params.filter === 'missing_isbn') {
      conditions.push(Prisma.sql`(b."isbn" IS NULL OR BTRIM(b."isbn") = '')`);
    } else if (params.filter === 'stale') {
      const staleCutoff = new Date(
        now.getTime() - this.getStaleHours() * 60 * 60 * 1000,
      );
      conditions.push(
        Prisma.sql`COALESCE(lp."recordedAt", b."updatedAt") < ${staleCutoff}`,
      );
    } else if (params.filter === 'price_outlier') {
      const maxPrice = this.getPriceOutlierMax();
      conditions.push(
        Prisma.sql`(lp."price" IS NOT NULL AND (lp."price" <= 0 OR lp."price" >= ${maxPrice}))`,
      );
    }

    if (params.q.length > 0) {
      const likePattern = `%${escapeLikePattern(params.q)}%`;
      const normalizedQ = normalizeString(params.q);
      const normLikePattern = normalizedQ
        ? `%${escapeLikePattern(normalizedQ)}%`
        : likePattern;
      const phoneticQ = toPhoneticKey(params.q);
      const phonLikePattern = phoneticQ
        ? `%${escapeLikePattern(phoneticQ)}%`
        : null;
      const isbnClean = params.q.replace(/[^0-9Xx]/g, '').toUpperCase();
      const isbnPrefix =
        isbnClean.length >= 3 && /^[0-9]{3,13}X?$/.test(isbnClean)
          ? `${isbnClean}%`
          : null;

      const qOrClauses: Prisma.Sql[] = [
        Prisma.sql`b."title" ILIKE ${likePattern} ESCAPE '\\'`,
        Prisma.sql`(b."normalizedTitle" IS NOT NULL AND (b."normalizedTitle" LIKE ${normLikePattern} ESCAPE '\\' OR b."normalizedTitle" ILIKE ${normLikePattern} ESCAPE '\\'))`,
        Prisma.sql`(b."author" IS NOT NULL AND b."author" ILIKE ${likePattern} ESCAPE '\\')`,
        Prisma.sql`EXISTS (
          SELECT 1
          FROM "BookAuthor" ba
          INNER JOIN "Author" a ON a."id" = ba."authorId"
          LEFT JOIN "AuthorAlias" aa ON aa."authorId" = a."id"
          WHERE ba."bookId" = b."id"
            AND (
              a."canonicalName" ILIKE ${likePattern} ESCAPE '\\'
              OR a."normalizedName" LIKE ${normLikePattern} ESCAPE '\\'
              OR a."normalizedName" ILIKE ${normLikePattern} ESCAPE '\\'
              OR aa."alias" ILIKE ${likePattern} ESCAPE '\\'
              OR aa."normalizedName" LIKE ${normLikePattern} ESCAPE '\\'
              OR aa."normalizedName" ILIKE ${normLikePattern} ESCAPE '\\'
            )
        )`,
      ];

      if (phonLikePattern) {
        qOrClauses.push(
          Prisma.sql`(b."phoneticTitle" IS NOT NULL AND b."phoneticTitle" LIKE ${phonLikePattern} ESCAPE '\\')`,
        );
      }

      if (isbnPrefix) {
        qOrClauses.push(
          Prisma.sql`(b."isbn" IS NOT NULL AND UPPER(b."isbn") LIKE ${isbnPrefix})`,
        );
      }

      if (useTrgm) {
        if (normalizedQ.length >= 3) {
          qOrClauses.push(
            Prisma.sql`(b."normalizedTitle" IS NOT NULL AND similarity(b."normalizedTitle", ${normalizedQ}) >= 0.35)`,
          );
        }
        if (phoneticQ.length >= 3) {
          qOrClauses.push(
            Prisma.sql`(b."phoneticTitle" IS NOT NULL AND similarity(b."phoneticTitle", ${phoneticQ}) >= 0.35)`,
          );
        }
      }

      conditions.push(Prisma.sql`(${Prisma.join(qOrClauses, ' OR ')})`);
    }

    if (conditions.length === 0) {
      return Prisma.empty;
    }

    return Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`;
  }

  private async runBookSearchSql(
    params: CatalogSearchParams,
    now: Date,
    useTrgm: boolean,
  ): Promise<{ total: number; ids: number[] }> {
    const whereClause = this.buildBookSearchWhereClause(params, now, useTrgm);
    const offset = (params.page - 1) * params.limit;

    const lateralJoin = Prisma.sql`
      LEFT JOIN LATERAL (
        SELECT bp."price", bp."recordedAt"
        FROM "BookPrice" bp
        WHERE bp."bookId" = b."id"
        ORDER BY bp."recordedAt" DESC
        LIMIT 1
      ) lp ON TRUE
    `;

    const [countRows, idRows] = await Promise.all([
      this.prisma.$queryRaw<CountRow[]>(Prisma.sql`
        SELECT COUNT(*)::bigint AS total
        FROM "Book" b
        ${lateralJoin}
        ${whereClause}
      `),
      this.prisma.$queryRaw<IdRow[]>(Prisma.sql`
        SELECT b."id"
        FROM "Book" b
        ${lateralJoin}
        ${whereClause}
        ORDER BY COALESCE(lp."recordedAt", b."updatedAt") DESC, b."id" DESC
        LIMIT ${params.limit}
        OFFSET ${offset}
      `),
    ]);

    const total = toCountNumber(countRows?.[0]?.total ?? 0);
    const ids = Array.isArray(idRows)
      ? idRows
          .map((row) => Number(row.id))
          .filter((id) => Number.isSafeInteger(id) && id > 0)
      : [];

    return { total, ids };
  }

  private async searchBooks(
    params: CatalogSearchParams,
    now: Date,
  ): Promise<{ total: number; items: CatalogBookSummary[] }> {
    const shouldTryTrgm = params.q.length >= 3;
    let total = 0;
    let ids: number[] = [];

    if (shouldTryTrgm) {
      try {
        const res = await this.runBookSearchSql(params, now, true);
        total = res.total;
        ids = res.ids;
      } catch (error) {
        this.logger.warn(
          `Catalog book pg_trgm search fell back to ILIKE: ${error instanceof Error ? error.message : String(error)}`,
        );
        const res = await this.runBookSearchSql(params, now, false);
        total = res.total;
        ids = res.ids;
      }
    } else {
      const res = await this.runBookSearchSql(params, now, false);
      total = res.total;
      ids = res.ids;
    }

    if (ids.length === 0) {
      return { total, items: [] };
    }

    const items = await this.hydrateBookSummaries(ids);
    return { total, items };
  }

  private buildAuthorSearchWhereClause(
    q: string,
    useTrgm: boolean,
  ): Prisma.Sql {
    if (!q) {
      return Prisma.empty;
    }

    const likePattern = `%${escapeLikePattern(q)}%`;
    const normalizedQ = normalizeAuthorText(q);
    const normLikePattern = normalizedQ
      ? `%${escapeLikePattern(normalizedQ)}%`
      : likePattern;
    const phoneticQ = toPhoneticKey(q);
    const phonLikePattern = phoneticQ
      ? `%${escapeLikePattern(phoneticQ)}%`
      : null;

    const orClauses: Prisma.Sql[] = [
      Prisma.sql`a."canonicalName" ILIKE ${likePattern} ESCAPE '\\'`,
      Prisma.sql`a."normalizedName" LIKE ${normLikePattern} ESCAPE '\\'`,
      Prisma.sql`a."normalizedName" ILIKE ${normLikePattern} ESCAPE '\\'`,
      Prisma.sql`EXISTS (
        SELECT 1
        FROM "AuthorAlias" aa
        WHERE aa."authorId" = a."id"
          AND (
            aa."alias" ILIKE ${likePattern} ESCAPE '\\'
            OR aa."normalizedName" LIKE ${normLikePattern} ESCAPE '\\'
            OR aa."normalizedName" ILIKE ${normLikePattern} ESCAPE '\\'
            ${phonLikePattern ? Prisma.sql`OR aa."phoneticKey" LIKE ${phonLikePattern} ESCAPE '\\'` : Prisma.empty}
            ${useTrgm && normalizedQ.length >= 3 ? Prisma.sql`OR similarity(aa."normalizedName", ${normalizedQ}) >= 0.35` : Prisma.empty}
            ${useTrgm && phoneticQ.length >= 3 ? Prisma.sql`OR similarity(aa."phoneticKey", ${phoneticQ}) >= 0.35` : Prisma.empty}
          )
      )`,
    ];

    if (phonLikePattern) {
      orClauses.push(
        Prisma.sql`a."phoneticKey" LIKE ${phonLikePattern} ESCAPE '\\'`,
      );
    }

    if (useTrgm) {
      if (normalizedQ.length >= 3) {
        orClauses.push(
          Prisma.sql`similarity(a."normalizedName", ${normalizedQ}) >= 0.35`,
        );
      }
      if (phoneticQ.length >= 3) {
        orClauses.push(
          Prisma.sql`similarity(a."phoneticKey", ${phoneticQ}) >= 0.35`,
        );
      }
    }

    return Prisma.sql`WHERE (${Prisma.join(orClauses, ' OR ')})`;
  }

  private async runAuthorSearchSql(
    params: CatalogSearchParams,
    useTrgm: boolean,
  ): Promise<{ total: number; ids: number[] }> {
    const whereClause = this.buildAuthorSearchWhereClause(params.q, useTrgm);
    const offset = (params.page - 1) * params.limit;

    const [countRows, idRows] = await Promise.all([
      this.prisma.$queryRaw<CountRow[]>(Prisma.sql`
        SELECT COUNT(*)::bigint AS total
        FROM "Author" a
        ${whereClause}
      `),
      this.prisma.$queryRaw<IdRow[]>(Prisma.sql`
        SELECT a."id"
        FROM "Author" a
        ${whereClause}
        ORDER BY a."updatedAt" DESC, a."id" DESC
        LIMIT ${params.limit}
        OFFSET ${offset}
      `),
    ]);

    const total = toCountNumber(countRows?.[0]?.total ?? 0);
    const ids = Array.isArray(idRows)
      ? idRows
          .map((row) => Number(row.id))
          .filter((id) => Number.isSafeInteger(id) && id > 0)
      : [];

    return { total, ids };
  }

  private async searchAuthors(
    params: CatalogSearchParams,
  ): Promise<{ total: number; items: CatalogAuthorSummary[] }> {
    const shouldTryTrgm = params.q.length >= 3;
    let total = 0;
    let ids: number[] = [];

    if (shouldTryTrgm) {
      try {
        const res = await this.runAuthorSearchSql(params, true);
        total = res.total;
        ids = res.ids;
      } catch (error) {
        this.logger.warn(
          `Catalog author pg_trgm search fell back to ILIKE: ${error instanceof Error ? error.message : String(error)}`,
        );
        const res = await this.runAuthorSearchSql(params, false);
        total = res.total;
        ids = res.ids;
      }
    } else {
      const res = await this.runAuthorSearchSql(params, false);
      total = res.total;
      ids = res.ids;
    }

    if (ids.length === 0) {
      return { total, items: [] };
    }

    const rows = await this.prisma.author.findMany({
      where: { id: { in: ids } },
      include: {
        aliases: {
          orderBy: { id: 'asc' },
        },
        _count: {
          select: { bookAuthors: true },
        },
      },
    });

    const byId = new Map(rows.map((a) => [a.id, a]));
    const items: CatalogAuthorSummary[] = [];

    for (const id of ids) {
      const author = byId.get(id);
      if (!author) continue;
      items.push({
        id: String(author.id),
        name: author.canonicalName,
        aliases: author.aliases.map((al) => al.alias),
        books_count: author._count?.bookAuthors ?? 0,
      });
    }

    return { total, items };
  }

  private async loadSiblingRows(
    primaryRows: HydratableBookRow[],
  ): Promise<HydratableBookRow[]> {
    const isbns = Array.from(
      new Set(
        primaryRows
          .map((row) => cleanOptionalIsbn(row.isbn))
          .filter((val): val is string => Boolean(val)),
      ),
    );
    const normalizedTitles = Array.from(
      new Set(
        primaryRows
          .filter((row) => !cleanOptionalIsbn(row.isbn) && row.normalizedTitle)
          .map((row) => row.normalizedTitle as string),
      ),
    );

    const orConditions: Prisma.BookWhereInput[] = [];
    if (isbns.length > 0) {
      orConditions.push({ isbn: { in: isbns } });
    }
    if (normalizedTitles.length > 0) {
      orConditions.push({ normalizedTitle: { in: normalizedTitles } });
    }

    if (orConditions.length === 0) {
      return primaryRows;
    }

    const siblings = (await this.prisma.book.findMany({
      where: { OR: orConditions },
      include: {
        store: true,
        prices: {
          orderBy: { recordedAt: 'desc' },
          take: 1,
        },
        bookAuthors: {
          include: {
            author: true,
          },
        },
      },
    })) as unknown as HydratableBookRow[];

    const byId = new Map<number, HydratableBookRow>();
    for (const row of primaryRows) {
      byId.set(row.id, row);
    }
    for (const row of siblings) {
      byId.set(row.id, row);
    }
    return Array.from(byId.values());
  }

  private async hydrateBookSummaries(
    orderedBookIds: number[],
  ): Promise<CatalogBookSummary[]> {
    if (orderedBookIds.length === 0) {
      return [];
    }

    const primaryRows = (await this.prisma.book.findMany({
      where: { id: { in: orderedBookIds } },
      include: {
        store: true,
        prices: {
          orderBy: { recordedAt: 'desc' },
          take: 1,
        },
        bookAuthors: {
          include: {
            author: true,
          },
        },
      },
    })) as unknown as HydratableBookRow[];

    if (primaryRows.length === 0) {
      return [];
    }

    const allCandidateRows = await this.loadSiblingRows(primaryRows);
    const byId = new Map(primaryRows.map((row) => [row.id, row]));

    const summaries: CatalogBookSummary[] = [];
    for (const id of orderedBookIds) {
      const book = byId.get(id);
      if (!book) continue;

      const siblings = allCandidateRows.filter((candidate) =>
        isCompatibleSibling(book, candidate),
      );
      const dedupedOffers = this.dedupeOffers(siblings);
      const minPrice = computeMinPrice(dedupedOffers);
      const latestUpdatedAt = this.computeLatestUpdatedAt(book, dedupedOffers);

      summaries.push({
        id: String(book.id),
        title: book.title,
        isbn: cleanOptionalIsbn(book.isbn),
        authors: collectAuthorsForGroup(book, siblings),
        min_price: minPrice,
        offers_count: dedupedOffers.length,
        updated_at: latestUpdatedAt,
      });
    }

    return summaries;
  }

  private dedupeOffers(rows: HydratableBookRow[]): CatalogBookOffer[] {
    const byUrl = new Map<string, CatalogBookOffer>();
    for (const row of rows) {
      const offer = rowToOffer(row);
      const key =
        normalizeBookLink(offer.url) || `${offer.store_name}:${row.id}`;
      const existing = byUrl.get(key);
      if (!existing || offer.updated_at > existing.updated_at) {
        byUrl.set(key, offer);
      }
    }
    return sortOffers(Array.from(byUrl.values()));
  }

  private computeLatestUpdatedAt(
    book: HydratableBookRow,
    offers: CatalogBookOffer[],
  ): string {
    let latest = getLatestOfferTimestamp(book).toISOString();
    for (const offer of offers) {
      if (offer.updated_at > latest) {
        latest = offer.updated_at;
      }
    }
    return latest;
  }

  async getBookDetail(idRaw: unknown): Promise<CatalogBookDetailResponse> {
    const bookId = this.parsePositiveIntId(idRaw, 'id');
    const book = (await this.prisma.book.findUnique({
      where: { id: bookId },
      include: {
        store: true,
        prices: {
          orderBy: { recordedAt: 'desc' },
          take: 1,
        },
        bookAuthors: {
          include: {
            author: true,
          },
        },
      },
    })) as unknown as HydratableBookRow | null;

    if (!book) {
      throw new NotFoundException(`Book ${bookId} not found`);
    }

    const candidateRows = await this.loadSiblingRows([book]);
    const siblings = candidateRows.filter((candidate) =>
      isCompatibleSibling(book, candidate),
    );
    const offers = this.dedupeOffers(siblings);
    const latestUpdatedAt = this.computeLatestUpdatedAt(book, offers);

    return {
      id: String(book.id),
      title: book.title,
      isbn: cleanOptionalIsbn(book.isbn),
      authors: collectAuthorsForGroup(book, siblings),
      updated_at: latestUpdatedAt,
      offers,
    };
  }

  private async callStoreWithTimeout(
    apiCall: ApiCall,
    query: string,
    preferIsbnMethod: boolean,
  ): Promise<IBookInfo[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timeout after ${API_TIMEOUT}ms`)),
        API_TIMEOUT,
      );
    });

    try {
      const invocation =
        preferIsbnMethod && hasSearchByIsbn(apiCall.service)
          ? apiCall.service.searchByIsbn(query)
          : apiCall.service.search(query);
      const raw = await Promise.race([invocation, timeoutPromise]);
      return Array.isArray(raw) ? raw : [];
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private filterMatchedRefreshCandidates(
    candidates: IBookInfo[],
    book: HydratableBookRow,
    cleanIsbn: string | null,
    primaryAuthor?: string,
  ): IBookInfo[] {
    if (candidates.length === 0) {
      return [];
    }

    const targetLink = normalizeBookLink(book.link);
    const matchedByLinkOrIsbn: IBookInfo[] = [];
    const compatibleCandidates: IBookInfo[] = [];

    for (const candidate of candidates) {
      if (!candidate.link || !candidate.title) continue;
      const candLink = normalizeBookLink(candidate.link);
      const candIsbn = normalizeIsbn(candidate.isbn);

      if (targetLink && candLink === targetLink) {
        matchedByLinkOrIsbn.push(candidate);
        continue;
      }

      if (cleanIsbn && candIsbn && candIsbn === cleanIsbn) {
        matchedByLinkOrIsbn.push(candidate);
        continue;
      }

      // Skip candidates that explicitly carry a DIFFERENT ISBN
      if (cleanIsbn && candIsbn && candIsbn !== cleanIsbn) {
        continue;
      }

      compatibleCandidates.push(candidate);
    }

    if (matchedByLinkOrIsbn.length > 0) {
      return matchedByLinkOrIsbn.map((item) => ({
        ...item,
        isbn: normalizeIsbn(item.isbn) ?? cleanIsbn ?? null,
      }));
    }

    if (compatibleCandidates.length === 0) {
      return [];
    }

    let fuzzyMatched = fuzzyMatching(
      book.title,
      [compatibleCandidates] as unknown as IBookInfo[],
      primaryAuthor,
    );

    if (fuzzyMatched.length === 0) {
      fuzzyMatched = matchBooksPhonetically(
        book.title,
        [compatibleCandidates],
        primaryAuthor,
      );
    }

    return fuzzyMatched.map((item) => ({
      ...item,
      isbn: normalizeIsbn(item.isbn) ?? cleanIsbn ?? null,
    }));
  }

  async refreshBook(idRaw: unknown): Promise<CatalogBookRefreshResponse> {
    const bookId = this.parsePositiveIntId(idRaw, 'id');
    if (!this.booksService || !this.booksRepository) {
      throw new ServiceUnavailableException(
        'Book refresh dependencies are unavailable',
      );
    }

    const book = (await this.prisma.book.findUnique({
      where: { id: bookId },
      include: {
        store: true,
        prices: {
          orderBy: { recordedAt: 'desc' },
          take: 1,
        },
        bookAuthors: {
          include: {
            author: true,
          },
        },
      },
    })) as unknown as (HydratableBookRow & { queryId: number | null }) | null;

    if (!book) {
      throw new NotFoundException(`Book ${bookId} not found`);
    }

    const cleanIsbn = normalizeIsbn(book.isbn);
    const primaryAuthor =
      book.bookAuthors?.[0]?.author?.canonicalName ??
      book.author?.trim() ??
      undefined;
    const titleAuthorQuery = [book.title, primaryAuthor]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join(' ')
      .trim();

    const apiCalls = this.booksService.getApiCalls();

    const storeOutcomes = await Promise.all(
      apiCalls.map(
        async (
          apiCall,
        ): Promise<{
          summary: CatalogRefreshStoreSummary;
          matchedBooks: IBookInfo[];
        }> => {
          if (
            this.circuitBreaker &&
            !this.circuitBreaker.canRequest(apiCall.name)
          ) {
            return {
              summary: {
                store_name: apiCall.name,
                status: 'error',
                error: 'Circuit breaker open',
              },
              matchedBooks: [],
            };
          }

          try {
            let candidates: IBookInfo[] = [];

            if (cleanIsbn) {
              candidates = await this.callStoreWithTimeout(
                apiCall,
                cleanIsbn,
                true,
              );
              let matched = this.filterMatchedRefreshCandidates(
                candidates,
                book,
                cleanIsbn,
                primaryAuthor,
              );

              // Fall back to title query for stores whose search endpoint does not index ISBNs
              if (matched.length === 0 && book.title.trim().length > 0) {
                const titleCandidates = await this.callStoreWithTimeout(
                  apiCall,
                  book.title,
                  false,
                );
                matched = this.filterMatchedRefreshCandidates(
                  titleCandidates,
                  book,
                  cleanIsbn,
                  primaryAuthor,
                );
              }

              this.circuitBreaker?.recordSuccess(apiCall.name);

              if (matched.length > 0) {
                return {
                  summary: {
                    store_name: apiCall.name,
                    status: 'updated',
                    error: null,
                  },
                  matchedBooks: matched,
                };
              }

              return {
                summary: {
                  store_name: apiCall.name,
                  status: 'not_found',
                  error: null,
                },
                matchedBooks: [],
              };
            }

            candidates = await this.callStoreWithTimeout(
              apiCall,
              titleAuthorQuery || book.title,
              false,
            );
            const matched = this.filterMatchedRefreshCandidates(
              candidates,
              book,
              null,
              primaryAuthor,
            );
            this.circuitBreaker?.recordSuccess(apiCall.name);

            if (matched.length > 0) {
              return {
                summary: {
                  store_name: apiCall.name,
                  status: 'updated',
                  error: null,
                },
                matchedBooks: matched,
              };
            }

            return {
              summary: {
                store_name: apiCall.name,
                status: 'not_found',
                error: null,
              },
              matchedBooks: [],
            };
          } catch (error) {
            this.circuitBreaker?.recordFailure(apiCall.name, error);
            const message =
              error instanceof Error ? error.message : String(error);
            return {
              summary: {
                store_name: apiCall.name,
                status: 'error',
                error: message.slice(0, 240),
              },
              matchedBooks: [],
            };
          }
        },
      ),
    );

    const allMatched = storeOutcomes.flatMap((o) => o.matchedBooks);
    if (allMatched.length > 0) {
      await this.booksRepository.saveBooks(allMatched, book.queryId);
      if (this.catalogCache) {
        await this.catalogCache.indexBooks(
          allMatched,
          book.title,
          cleanIsbn ?? undefined,
        );
      }
    }

    const refreshedDetail = await this.getBookDetail(bookId);
    return {
      ...refreshedDetail,
      refresh_summary: storeOutcomes.map((o) => o.summary),
    };
  }

  async getAuthorDetail(
    idRaw: unknown,
    pagination: { page: number; limit: number },
  ): Promise<CatalogAuthorDetailResponse> {
    const authorId = this.parsePositiveIntId(idRaw, 'id');
    const author = await this.prisma.author.findUnique({
      where: { id: authorId },
      include: {
        aliases: {
          orderBy: { id: 'asc' },
        },
      },
    });

    if (!author) {
      throw new NotFoundException(`Author ${authorId} not found`);
    }

    const skip = (pagination.page - 1) * pagination.limit;
    const [total, links] = await Promise.all([
      this.prisma.bookAuthor.count({ where: { authorId } }),
      this.prisma.bookAuthor.findMany({
        where: { authorId },
        select: { bookId: true },
        orderBy: [{ book: { updatedAt: 'desc' } }, { bookId: 'desc' }],
        skip,
        take: pagination.limit,
      }),
    ]);

    const bookIds = links.map((l) => l.bookId);
    const hydrated = await this.hydrateBookSummaries(bookIds);
    const items: CatalogAuthorBookItem[] = hydrated.map((item) => ({
      id: item.id,
      title: item.title,
      isbn: item.isbn,
      min_price: item.min_price,
      offers_count: item.offers_count,
      updated_at: item.updated_at,
    }));

    return {
      id: String(author.id),
      name: author.canonicalName,
      aliases: author.aliases.map((a) => ({
        id: String(a.id),
        alias: a.alias,
      })),
      books_count: total,
      books: {
        page: pagination.page,
        limit: pagination.limit,
        total,
        items,
      },
    };
  }

  async addAuthorAlias(
    idRaw: unknown,
    aliasRaw: unknown,
  ): Promise<CatalogAuthorAliasesUpdateResponse> {
    const authorId = this.parsePositiveIntId(idRaw, 'id');
    if (typeof aliasRaw !== 'string') {
      throw new BadRequestException('Field "alias" must be a non-empty string');
    }
    const alias = aliasRaw.trim();
    if (alias.length === 0 || alias.length > MAX_ALIAS_LENGTH) {
      throw new BadRequestException(
        `Field "alias" must be between 1 and ${MAX_ALIAS_LENGTH} characters`,
      );
    }

    const normalizedName = normalizeAuthorText(alias);
    const phoneticKey = toPhoneticKey(normalizedName);
    if (!normalizedName || normalizedName.length < 2) {
      throw new BadRequestException(
        'Field "alias" must contain valid searchable characters',
      );
    }

    const author = await this.prisma.author.findUnique({
      where: { id: authorId },
    });
    if (!author) {
      throw new NotFoundException(`Author ${authorId} not found`);
    }

    await this.prisma.authorAlias.upsert({
      where: {
        authorId_normalizedName: {
          authorId,
          normalizedName,
        },
      },
      update: {
        alias,
        phoneticKey,
      },
      create: {
        authorId,
        alias,
        normalizedName,
        phoneticKey,
      },
    });

    const updatedAliases = await this.prisma.authorAlias.findMany({
      where: { authorId },
      orderBy: { id: 'asc' },
    });

    return {
      id: String(author.id),
      name: author.canonicalName,
      aliases: updatedAliases.map((a) => ({
        id: String(a.id),
        alias: a.alias,
      })),
    };
  }

  async mergeAuthors(
    sourceIdRaw: unknown,
    targetIdRaw: unknown,
  ): Promise<CatalogAuthorMergeResponse> {
    const sourceId = this.parsePositiveIntId(sourceIdRaw, 'source_author_id');
    const targetId = this.parsePositiveIntId(targetIdRaw, 'target_author_id');

    if (sourceId === targetId) {
      throw new BadRequestException(
        'source_author_id and target_author_id must be different',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const [source, target] = await Promise.all([
        tx.author.findUnique({
          where: { id: sourceId },
          include: {
            aliases: true,
            bookAuthors: true,
          },
        }),
        tx.author.findUnique({
          where: { id: targetId },
          include: {
            aliases: true,
            bookAuthors: true,
          },
        }),
      ]);

      if (!source) {
        throw new NotFoundException(`Source author ${sourceId} not found`);
      }
      if (!target) {
        throw new NotFoundException(`Target author ${targetId} not found`);
      }

      // 1. Reassign books linked to source_author_id to target_author_id without duplicate join rows
      const existingTargetBookIds = new Set(
        target.bookAuthors.map((ba) => ba.bookId),
      );
      const booksToMove = source.bookAuthors.filter(
        (ba) => !existingTargetBookIds.has(ba.bookId),
      );

      if (booksToMove.length > 0) {
        await tx.bookAuthor.createMany({
          data: booksToMove.map((ba) => ({
            bookId: ba.bookId,
            authorId: targetId,
          })),
          skipDuplicates: true,
        });
      }

      await tx.bookAuthor.deleteMany({
        where: { authorId: sourceId },
      });

      const sourceBookIds = source.bookAuthors.map((ba) => ba.bookId);
      if (sourceBookIds.length > 0) {
        await tx.book.updateMany({
          where: {
            id: { in: sourceBookIds },
            author: {
              equals: source.canonicalName,
              mode: 'insensitive',
            },
          },
          data: {
            author: target.canonicalName,
            phoneticAuthor: target.phoneticKey,
          },
        });
      }

      // 2. Move aliases from source to target (deduplicating on normalizedName)
      const targetAliasNorms = new Set(
        target.aliases.map((a) => a.normalizedName),
      );

      for (const alias of source.aliases) {
        if (!targetAliasNorms.has(alias.normalizedName)) {
          await tx.authorAlias.update({
            where: { id: alias.id },
            data: { authorId: targetId },
          });
          targetAliasNorms.add(alias.normalizedName);
        } else {
          await tx.authorAlias.delete({
            where: { id: alias.id },
          });
        }
      }

      // Add source.canonicalName as a new alias on target if not already present
      const sourceCanonicalNorm =
        normalizeAuthorText(source.canonicalName) || source.normalizedName;
      const sourceCanonicalPhon =
        toPhoneticKey(sourceCanonicalNorm) || source.phoneticKey;
      if (sourceCanonicalNorm && !targetAliasNorms.has(sourceCanonicalNorm)) {
        await tx.authorAlias.create({
          data: {
            authorId: targetId,
            alias: source.canonicalName,
            normalizedName: sourceCanonicalNorm,
            phoneticKey: sourceCanonicalPhon,
          },
        });
      }

      // 3. Delete source author
      await tx.author.delete({
        where: { id: sourceId },
      });

      return {
        ok: true as const,
        target_author_id: String(targetId),
        moved_books_count: booksToMove.length,
      };
    });
  }

  private cloneBackfillJobState(
    job: AuthorBackfillJobState,
  ): AuthorBackfillJobState {
    return {
      ...job,
      stats: { ...job.stats },
    };
  }

  parseCacheClearScope(rawScope?: unknown): CacheClearScope {
    if (rawScope === undefined || rawScope === null || rawScope === '') {
      return 'search';
    }
    if (typeof rawScope !== 'string') {
      throw new BadRequestException(
        'Field "scope" must be one of: search, catalog, all',
      );
    }
    const normalized = rawScope.trim().toLowerCase();
    if (
      normalized !== 'search' &&
      normalized !== 'catalog' &&
      normalized !== 'all'
    ) {
      throw new BadRequestException(
        'Field "scope" must be one of: search, catalog, all',
      );
    }
    return normalized;
  }

  async clearSearchCache(
    rawScope?: unknown,
  ): Promise<AdminCacheClearResponse> {
    const scope = this.parseCacheClearScope(rawScope);
    const prefixes = CACHE_SCOPE_PREFIXES[scope];

    let keysCleared = 0;
    if (
      this.redisService &&
      typeof this.redisService.deleteByPrefix === 'function'
    ) {
      for (const prefix of prefixes) {
        keysCleared += await this.redisService.deleteByPrefix(prefix);
      }
    }

    this.logger.log(
      `[ADMIN CACHE CLEAR] scope=${scope}, keys_cleared=${keysCleared}`,
    );

    return {
      ok: true,
      scope,
      keys_cleared: keysCleared,
    };
  }

  parseBackfillOptions(raw?: {
    include_search_logs?: unknown;
    clear_cache?: unknown;
  }): { includeSearchLogs: boolean; clearCache: boolean } {
    let includeSearchLogs = true;
    let clearCache = true;

    if (
      raw?.include_search_logs !== undefined &&
      raw?.include_search_logs !== null
    ) {
      if (typeof raw.include_search_logs !== 'boolean') {
        throw new BadRequestException(
          'Field "include_search_logs" must be a boolean',
        );
      }
      includeSearchLogs = raw.include_search_logs;
    }

    if (raw?.clear_cache !== undefined && raw?.clear_cache !== null) {
      if (typeof raw.clear_cache !== 'boolean') {
        throw new BadRequestException('Field "clear_cache" must be a boolean');
      }
      clearCache = raw.clear_cache;
    }

    return { includeSearchLogs, clearCache };
  }

  startAuthorBackfill(rawOptions?: {
    include_search_logs?: unknown;
    clear_cache?: unknown;
  }): AuthorBackfillJobState {
    const { includeSearchLogs, clearCache } =
      this.parseBackfillOptions(rawOptions);

    if (this.backfillJob && this.backfillJob.status === 'running') {
      return {
        ...this.cloneBackfillJobState(this.backfillJob),
        already_running: true,
      };
    }

    const jobId = `backfill-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const job: AuthorBackfillJobState = {
      job_id: jobId,
      status: 'running',
      already_running: false,
      phase: includeSearchLogs ? 'search_logs' : 'books',
      include_search_logs: includeSearchLogs,
      clear_cache: clearCache,
      started_at: new Date().toISOString(),
      finished_at: null,
      cache_keys_cleared: 0,
      error: null,
      stats: createEmptyBackfillStats(),
    };

    this.backfillJob = job;
    this.activeBackfillPromise = this.runBackgroundAuthorBackfill(job);

    return this.cloneBackfillJobState(job);
  }

  private async runBackgroundAuthorBackfill(
    job: AuthorBackfillJobState,
  ): Promise<void> {
    try {
      const finalStats = await runAuthorBackfill(
        this.prisma as unknown as BackfillPrismaClient,
        {
          includeSearchLogs: job.include_search_logs,
          onProgress: (phase, stats) => {
            job.phase = phase;
            job.stats = { ...stats };
          },
          logger: (msg) => this.logger.log(msg),
        },
      );

      job.stats = { ...finalStats };

      if (job.clear_cache) {
        try {
          const cleared = await this.clearSearchCache('all');
          job.cache_keys_cleared = cleared.keys_cleared;
        } catch (cacheError) {
          this.logger.warn(
            `[ADMIN BACKFILL] Completed DB backfill but failed to clear Redis cache: ${cacheError instanceof Error ? cacheError.message : String(cacheError)}`,
          );
        }
      }

      job.phase = 'completed';
      job.status = 'completed';
      job.finished_at = new Date().toISOString();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error ?? 'Unknown error');
      this.logger.error(`[ADMIN BACKFILL] Job ${job.job_id} failed: ${message}`);
      job.status = 'failed';
      job.error = message.slice(0, 500);
      job.finished_at = new Date().toISOString();
    } finally {
      this.activeBackfillPromise = null;
    }
  }

  async waitForActiveBackfill(): Promise<void> {
    if (this.activeBackfillPromise) {
      await this.activeBackfillPromise;
    }
  }

  async getAuthorBackfillStatus(): Promise<AuthorBackfillStatusResponse> {
    const safeCount = async (fn: (() => Promise<number>) | undefined) => {
      if (typeof fn !== 'function') return 0;
      try {
        const res = await fn();
        return Number.isFinite(res) ? res : 0;
      } catch {
        return 0;
      }
    };

    const [
      totalBooks,
      booksWithAuthor,
      totalAuthors,
      totalAliases,
      totalBookAuthorLinks,
    ] = await Promise.all([
      safeCount(
        typeof this.prisma.book?.count === 'function'
          ? () => this.prisma.book.count()
          : undefined,
      ),
      safeCount(
        typeof this.prisma.book?.count === 'function'
          ? () =>
              this.prisma.book.count({
                where: {
                  AND: [{ author: { not: null } }, { author: { not: '' } }],
                },
              })
          : undefined,
      ),
      safeCount(
        typeof this.prisma.author?.count === 'function'
          ? () => this.prisma.author.count()
          : undefined,
      ),
      safeCount(
        typeof this.prisma.authorAlias?.count === 'function'
          ? () => this.prisma.authorAlias.count()
          : undefined,
      ),
      safeCount(
        typeof this.prisma.bookAuthor?.count === 'function'
          ? () => this.prisma.bookAuthor.count()
          : undefined,
      ),
    ]);

    const baseState: AuthorBackfillJobState = this.backfillJob
      ? this.cloneBackfillJobState(this.backfillJob)
      : {
          job_id: null,
          status: 'idle',
          phase: 'idle',
          include_search_logs: true,
          clear_cache: true,
          started_at: null,
          finished_at: null,
          cache_keys_cleared: 0,
          error: null,
          stats: createEmptyBackfillStats(),
        };

    return {
      ...baseState,
      catalog_counts: {
        total_books: totalBooks,
        books_with_author: booksWithAuthor,
        total_authors: totalAuthors,
        total_aliases: totalAliases,
        total_book_author_links: totalBookAuthorLinks,
      },
    };
  }
}

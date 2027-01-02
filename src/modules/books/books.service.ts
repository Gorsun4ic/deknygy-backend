import {
  BadRequestException,
  Injectable,
  Logger,
  HttpException,
  HttpStatus,
  Optional,
} from '@nestjs/common';
import {
  YakabooApiService,
  NashformatApiService,
  AprioriApiService,
  VivatApiService,
  StaryLevApiService,
  MegogoApiService,
  LaboratoryService,
  KSDService,
  ReadEatService,
  BookYeApiService,
  KnygolandApiService,
  RidnamovaApiService,
  ArthussApiService,
} from '../search-providers';
import { getSearchCacheTtlSeconds } from './constants/cacheTTL';
import {
  getSearchFanoutBudgetMs,
  getStoreScraperTimeoutMs,
} from './constants/api-timeout';
import {
  type FormatType,
  type IBookInfo,
} from '../common/interfaces/api/book.info';
import { RedisService } from '../redis/redis.service';
import { BooksRepository } from './books.repository';
import { SearchLogService } from '../analytics/services/user/search-log.service';
import { resolveAndGroupBooks } from './lib/merge/resolveAndGroupBooks';
import {
  selectPrimaryOffer,
  sortOffersByInStockPrice,
} from './lib/merge/dedup-matcher.util';
import { canonicalizeOfferLink } from './lib/merge/mergeGroups';
import {
  enrichPublishers,
  normalizeOfferForResponse,
  normalizeOfferPrice,
  normalizePublisherName,
  resolveOfferInStock,
} from './utils/publisher-enrichment.util';
import {
  canonicalFormatToCode,
  canonicalizeOfferUrl as canonicalizeSharedOfferUrl,
  classifyOfferFormat,
  compareOffersPaperFirst,
  computePaperFirstMinPrice,
  deduplicateOffersByCanonicalUrl,
  formatCodeToCanonicalFormat,
  resolveFormatConflict,
} from './utils/offer-format.util';
import { fuzzyMatching } from './lib/fuzzy-filtering/fuzzyMatching';
import { getTitleWithoutAuthor } from './lib/getTitleWithoutAuthor';
import { type ApiCall } from './interfaces/services.type';
import {
  callMultipleAPIs,
  callMultipleAPIsWithMeta,
  type MultiApiCallSummary,
} from './lib/callMultipleAPIs';
import { runWithHttpAbortSignal } from '../common/http/resilient-http.config';
import { uniqifyBooks } from './lib/unuiqifyBooks';
import { CacheLogService } from '../analytics/services/user/cache-log.service';
import { type IBookGroupResult } from './interfaces/book.group';
import stringSimilarity from 'string-similarity-js';
import { YAKABOO_AUTHOR_SIMILARITY_THRESHOLD } from './constants/fuzzy-thresholds';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { CatalogCacheService } from './catalog/catalog-cache.service';
import {
  AuthorCatalogService,
  normalizeAuthorText,
} from './catalog/author-catalog.service';
import { SearchSynonymsService } from './catalog/search-synonyms.service';
import { QueryNormalizer, hasLatinCharacters } from './utils/query-normalizer';
import { matchBooksPhonetically } from './utils/phonetic-matching.util';
import {
  extractCanonicalQuerySpan,
  phoneticSimilarity,
  sanitizeStoreSearchQuery,
  toPhoneticKey,
} from './utils/phonetic.util';
import { normalizeString } from './utils/normalizeString';
import { normalizeIsbn } from './utils/isbn.util';
import {
  applyMerchRankingPenalty,
  isMerchTitle,
  queryExplicitlyRequestsMerch,
} from './utils/merch-penalty.util';

export interface SearchDebugStoreTrace {
  store_name: string;
  source: 'cache' | 'live' | 'skipped';
  latency_ms: number;
  results_count: number;
  error: string | null;
}

export interface SearchPipelineDebugResponse {
  raw_query: string;
  normalized_query: string;
  synonym_applied: string | null;
  phonetic_key: string;
  detected_isbn: string | null;
  local_author_match: string | null;
  local_db_hit: boolean;
  yakaboo_called: boolean;
  total_latency_ms: number;
  stores: SearchDebugStoreTrace[];
}

export interface SearchAsUserOffer {
  store_name: string;
  price: number | null;
  currency: string;
  in_stock: boolean;
  url: string;
  publisher: string | null;
  format: FormatType;
}

export interface SearchAsUserResultItem {
  id: string | null;
  title: string;
  author: string | null;
  isbn: string | null;
  publisher?: string | null;
  min_price: number | null;
  offers: SearchAsUserOffer[];
}

export interface SearchAsUserResponse {
  query: string;
  normalized_query: string;
  total_results: number;
  latency_ms: number;
  results: SearchAsUserResultItem[];
}

export interface ExecuteSearchOptions {
  skipAnalytics?: boolean;
  bypassCache?: boolean;
}

interface ExecuteSearchWithMetaResult {
  results: IBookGroupResult[];
  normalizedQuery: string;
  fromResponseCache?: boolean;
  hasBookIds?: boolean;
  cacheKey?: string;
}

interface SearchLatencyMetrics {
  query: string;
  startedAt: number;
  cacheHit: boolean;
  dbMs: number;
  fanoutMs: number;
  slowestStore: string | null;
  slowestStoreMs: number;
  timedOutStores: Set<string>;
}

interface IsbnOfferCandidate {
  book: IBookInfo;
  priority: number;
  isLive: boolean;
}

@Injectable()
export class BooksService {
  private readonly inFlightBackgroundRefreshes = new Set<string>();
  constructor(
    private readonly yakabooApiService: YakabooApiService,
    private readonly nashformatApiService: NashformatApiService,
    private readonly aprioriApiService: AprioriApiService,
    private readonly vivatApiService: VivatApiService,
    private readonly staryLevApiService: StaryLevApiService,
    private readonly megogoApiService: MegogoApiService,
    private readonly laboratoryService: LaboratoryService,
    private readonly ksdService: KSDService,
    private readonly readEatService: ReadEatService,
    private readonly bookYeApiService: BookYeApiService,
    private readonly knygolandApiService: KnygolandApiService,
    private readonly ridnamovaApiService: RidnamovaApiService,
    private readonly arthussApiService: ArthussApiService,
    private readonly logger: Logger,
    private readonly redisService: RedisService,
    private readonly booksRepository: BooksRepository,
    private readonly searchLogService: SearchLogService,
    private readonly cacheLogService: CacheLogService,
    private readonly circuitBreaker: StoreCircuitBreakerService,
    private readonly catalogCache: CatalogCacheService,
    @Optional() private readonly authorCatalog?: AuthorCatalogService,
    @Optional() private readonly synonymsService?: SearchSynonymsService,
  ) {}

  private extractBookLinks(groupedResults: IBookGroupResult[]): string[] {
    const links: string[] = [];
    for (const group of groupedResults) {
      for (const groupData of Object.values(group)) {
        for (const formatType of [1, 2, 3] as const) {
          const books = groupData.books[formatType] || [];
          for (const book of books) {
            if (book.link) {
              links.push(book.link);
            }
          }
        }
      }
    }
    return [...new Set(links)];
  }

  getApiCalls(): ApiCall[] {
    return [
      { name: 'Yakaboo', service: this.yakabooApiService },
      { name: 'Nashformat', service: this.nashformatApiService },
      { name: 'Apriori', service: this.aprioriApiService },
      { name: 'Vivat', service: this.vivatApiService },
      { name: 'Stary Lev', service: this.staryLevApiService },
      { name: 'Megogo', service: this.megogoApiService },
      { name: 'Laboratory', service: this.laboratoryService },
      { name: 'KSD', service: this.ksdService },
      { name: 'ReadEat', service: this.readEatService },
      { name: 'BookYe', service: this.bookYeApiService },
      { name: 'Knygoland', service: this.knygolandApiService },
      { name: 'Ridnamova', service: this.ridnamovaApiService },
      { name: 'Arthuss', service: this.arthussApiService },
    ];
  }

  private get apiCalls(): ApiCall[] {
    return this.getApiCalls();
  }

  private async safeYakabooLookup(
    label: string,
    fn: () => Promise<IBookInfo[]>,
    timeoutMs: number = getStoreScraperTimeoutMs(),
  ): Promise<{
    books: IBookInfo[];
    failed: boolean;
    timedOut: boolean;
    latencyMs: number;
  }> {
    if (!this.circuitBreaker.canRequest('Yakaboo')) {
      this.logger.warn(
        `Skipping Yakaboo ${label} lookup — circuit breaker is OPEN`,
      );
      return { books: [], failed: true, timedOut: false, latencyMs: 0 };
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const err = new Error(
          `Yakaboo ${label} timed out after ${timeoutMs}ms`,
        );
        err.name = 'TimeoutError';
        reject(err);
      }, timeoutMs);
    });

    try {
      const result = await Promise.race([
        runWithHttpAbortSignal(controller.signal, fn),
        timeoutPromise,
      ]);
      const books = Array.isArray(result) ? result : [];
      this.circuitBreaker.recordSuccess('Yakaboo');
      return {
        books,
        failed: false,
        timedOut: false,
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      const timedOut = controller.signal.aborted;
      this.circuitBreaker.recordFailure('Yakaboo', error);
      this.logger.warn(
        `Yakaboo ${label} lookup failed (non-fatal, degrading gracefully): ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        books: [],
        failed: true,
        timedOut,
        latencyMs: Date.now() - startedAt,
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private mergeWithCachedFallback(
    liveResultsByStore: IBookInfo[][],
    cachedFallbackBooks: IBookInfo[],
  ): IBookInfo[][] {
    if (cachedFallbackBooks.length === 0) {
      return liveResultsByStore;
    }

    const liveLinks = new Set(
      liveResultsByStore
        .flat()
        .map((book) => book.link)
        .filter(Boolean),
    );

    const uniqueFallback = cachedFallbackBooks.filter(
      (book) => book.link && !liveLinks.has(book.link),
    );

    if (uniqueFallback.length === 0) {
      return liveResultsByStore;
    }

    return [...liveResultsByStore, uniqueFallback];
  }

  private matchesStoreName(
    bookStore: string | null | undefined,
    apiCallName: string,
  ): boolean {
    const storeLower = (bookStore || '').trim().toLowerCase();
    const targetLower = apiCallName.trim().toLowerCase();
    if (!storeLower || !targetLower) {
      return false;
    }
    return (
      storeLower === targetLower ||
      storeLower.includes(targetLower) ||
      targetLower.includes(storeLower)
    );
  }

  private canonicalizeOfferUrl(url: string | null | undefined): string {
    return canonicalizeSharedOfferUrl(url);
  }

  private async callSingleStoreWithTimeout(
    call: ApiCall,
    query: string,
    timeout: number = getStoreScraperTimeoutMs(),
  ): Promise<{
    books: IBookInfo[];
    ok: boolean;
    timedOut: boolean;
    latencyMs: number;
  }> {
    if (!this.circuitBreaker.canRequest(call.name)) {
      this.logger.warn(`Skipping [${call.name}] API — circuit breaker is OPEN`);
      return { books: [], ok: false, timedOut: false, latencyMs: 0 };
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const err = new Error(`${call.name} API timed out after ${timeout}ms`);
        err.name = 'TimeoutError';
        reject(err);
      }, timeout);
    });

    try {
      const invoke = (): Promise<IBookInfo[]> => {
        const fn = call.service.search.bind(call.service) as (
          q: string,
          signal?: AbortSignal,
        ) => Promise<IBookInfo[]>;
        return call.service.search.length >= 2
          ? fn(query, controller.signal)
          : fn(query);
      };
      const result = await Promise.race([
        runWithHttpAbortSignal(controller.signal, invoke),
        timeoutPromise,
      ]);
      const books = Array.isArray(result) ? result : [];
      this.circuitBreaker.recordSuccess(call.name);
      return {
        books,
        ok: true,
        timedOut: false,
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      const timedOut = controller.signal.aborted;
      this.circuitBreaker.recordFailure(call.name, error);
      this.logger.warn(
        `Error calling ${call.name} API during ISBN fan-out: ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        books: [],
        ok: false,
        timedOut,
        latencyMs: Date.now() - startedAt,
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private dedupeIsbnOffers(
    candidates: IsbnOfferCandidate[],
    detectedIsbn: string,
  ): { books: IBookInfo[]; liveBooks: IBookInfo[] } {
    const bestByKey = new Map<string, IsbnOfferCandidate>();

    for (const candidate of candidates) {
      const { book } = candidate;
      if (!book || !book.link || !book.title) {
        continue;
      }

      const bookIsbn = normalizeIsbn(book.isbn);
      if (bookIsbn && bookIsbn !== detectedIsbn) {
        continue;
      }

      const storeKey = (book.store || '').trim().toLowerCase();
      const urlKey = this.canonicalizeOfferUrl(book.link) || book.link.trim();
      const dedupeKey = `${storeKey}::${urlKey}`;

      const classifiedFormat = classifyOfferFormat(book);
      const enriched: IsbnOfferCandidate = {
        ...candidate,
        book: {
          ...book,
          isbn: bookIsbn ?? detectedIsbn,
          format: canonicalFormatToCode(classifiedFormat),
          publisher: normalizePublisherName(book.publisher),
        },
      };

      const existing = bestByKey.get(dedupeKey);
      if (!existing) {
        bestByKey.set(dedupeKey, enriched);
        continue;
      }

      const existingExactIsbn =
        normalizeIsbn(existing.book.isbn) === detectedIsbn;
      const incomingExactIsbn = bookIsbn === detectedIsbn;
      const resolvedFormatCode = canonicalFormatToCode(
        resolveFormatConflict(
          classifyOfferFormat(existing.book),
          classifiedFormat,
        ),
      );
      const preservedPublisher =
        normalizePublisherName(existing.book.publisher) ??
        normalizePublisherName(enriched.book.publisher) ??
        null;

      const shouldReplace =
        enriched.priority > existing.priority ||
        (enriched.priority === existing.priority &&
          ((incomingExactIsbn && !existingExactIsbn) ||
            (incomingExactIsbn === existingExactIsbn &&
              enriched.isLive &&
              !existing.isLive) ||
            (incomingExactIsbn === existingExactIsbn &&
              enriched.isLive === existing.isLive &&
              !enriched.book.isCachedPrice &&
              Boolean(existing.book.isCachedPrice))));

      if (shouldReplace) {
        bestByKey.set(dedupeKey, {
          ...enriched,
          book: {
            ...enriched.book,
            format: resolvedFormatCode,
            publisher:
              normalizePublisherName(enriched.book.publisher) ??
              preservedPublisher,
          },
        });
      } else {
        bestByKey.set(dedupeKey, {
          ...existing,
          book: {
            ...existing.book,
            format: resolvedFormatCode,
            publisher:
              normalizePublisherName(existing.book.publisher) ??
              preservedPublisher,
          },
        });
      }
    }

    const winners = Array.from(bestByKey.values());
    return {
      books: winners.map((w) => w.book),
      liveBooks: winners
        .filter((w) => w.isLive && !w.book.isCachedPrice)
        .map((w) => w.book),
    };
  }

  /**
   * Checks whether a bookstore offer's author matches a resolved canonical author
   * (handles apostrophes, surname-only / abbreviated formats like "Жадан С.",
   * and cross-script phonetic equivalents like "Джордж Орвелл" <-> "George Orwell").
   */
  private matchesCanonicalAuthor(
    bookAuthor: string | null | undefined,
    canonicalAuthor: string,
    matchedAlias?: string,
  ): boolean {
    if (!bookAuthor || !bookAuthor.trim()) {
      return false;
    }

    const canonicalNorm = normalizeAuthorText(canonicalAuthor);
    const bookNorm = normalizeAuthorText(bookAuthor);
    if (!canonicalNorm || !bookNorm) {
      return false;
    }

    if (
      bookNorm === canonicalNorm ||
      stringSimilarity(canonicalNorm, bookNorm) >= 0.45 ||
      phoneticSimilarity(canonicalAuthor, bookAuthor) >= 0.55
    ) {
      return true;
    }

    const bookNormTokens = bookNorm.split(/\s+/).filter(Boolean);
    const bookPhonTokens = toPhoneticKey(bookAuthor)
      .split(/\s+/)
      .filter(Boolean);

    const canonicalNormTokens = canonicalNorm
      .split(/\s+/)
      .filter((t) => t.length >= 4);
    // Prioritize surname token (last significant token) plus matchedAlias tokens
    const targetTokens = new Set<string>();
    if (canonicalNormTokens.length >= 2) {
      targetTokens.add(canonicalNormTokens[canonicalNormTokens.length - 1]);
    } else {
      for (const token of canonicalNormTokens) {
        targetTokens.add(token);
      }
    }
    if (matchedAlias) {
      for (const token of normalizeAuthorText(matchedAlias)
        .split(/\s+/)
        .filter((t) => t.length >= 4)) {
        targetTokens.add(token);
      }
    }

    for (const target of targetTokens) {
      if (bookNormTokens.includes(target)) {
        return true;
      }
      const targetPhon = toPhoneticKey(target);
      if (!targetPhon || targetPhon.length < 3) continue;
      if (
        bookPhonTokens.some(
          (bt) =>
            bt === targetPhon ||
            (bt.length >= 4 && phoneticSimilarity(targetPhon, bt) >= 0.78),
        )
      ) {
        return true;
      }
    }

    return false;
  }

  /**
   * Checks whether a candidate book strongly matches the user's query by TITLE
   * while being written by a DIFFERENT author than a colliding Author table entry
   * (e.g., query "гаррі поттер" matching J.K. Rowling's "Гаррі Поттер ..." vs.
   * legal historian author "Harry Potter").
   */
  private isStrongTitleCollisionMatch(
    book: IBookInfo,
    query: string,
    matchedAuthorCanonical: string,
    matchedAlias: string | undefined,
    allowMerch: boolean,
  ): boolean {
    if (!book?.title) return false;
    if (!allowMerch && isMerchTitle(book.title)) return false;

    // Books written by the matched author belong to the author side, not a title collision
    if (
      book.author &&
      this.matchesCanonicalAuthor(
        book.author,
        matchedAuthorCanonical,
        matchedAlias,
      )
    ) {
      return false;
    }

    const queryPhon = toPhoneticKey(query);
    const titlePhon = toPhoneticKey(book.title);
    if (!queryPhon || !titlePhon || queryPhon.length < 4) {
      return false;
    }

    if (
      titlePhon === queryPhon ||
      ` ${titlePhon} `.includes(` ${queryPhon} `)
    ) {
      return true;
    }

    return phoneticSimilarity(query, book.title) >= 0.72;
  }

  /**
   * Estimates overall catalog/store signal strength for comparing author-only matches
   * against competing title matches (distinct titles + in-stock offers + total offers).
   */
  private computeSearchSignalStrength(
    books: IBookInfo[],
    allowMerch: boolean,
  ): number {
    const nonMerch = allowMerch
      ? books
      : books.filter((b) => Boolean(b?.title) && !isMerchTitle(b.title));
    if (nonMerch.length === 0) return 0;

    const uniqueTitles = new Set(
      nonMerch.map((b) => normalizeString(b.title)).filter(Boolean),
    ).size;
    const inStockOffers = nonMerch.filter((b) => b.available !== false).length;
    return uniqueTitles * 2 + inStockOffers + nonMerch.length * 0.5;
  }

  /**
   * Appends secondary author-collision offers below dominant title matches without duplicating URLs.
   */
  private appendAuthorCollisionCarryover(
    primaryBooks: IBookInfo[],
    authorCollisionBooks: IBookInfo[],
  ): IBookInfo[] {
    if (authorCollisionBooks.length === 0) {
      return primaryBooks;
    }
    const seen = new Set<string>();
    const out: IBookInfo[] = [];

    for (const book of primaryBooks) {
      const key =
        this.canonicalizeOfferUrl(book.link) ||
        (book.link || '').trim().toLowerCase();
      if (key) seen.add(key);
      out.push(book);
    }

    for (const book of authorCollisionBooks) {
      const key =
        this.canonicalizeOfferUrl(book.link) ||
        (book.link || '').trim().toLowerCase();
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      out.push({
        ...book,
        _titleSimilarity: Math.min(book._titleSimilarity ?? 0.45, 0.45),
      });
    }

    return out;
  }

  /**
   * Discovers a canonical spelling (e.g., "Intermezzo" for "інтермецо" or "Гаррі Поттер" for "гарі потер")
   * from candidate books when the canonical spelling differs from the user's raw/normalized query.
   */
  private discoverCanonicalQueryFromResults(
    query: string,
    booksByStore: IBookInfo[][],
  ): string | null {
    const literalQuery = normalizeAuthorText(query);
    if (!literalQuery) return null;

    const flat = booksByStore.flat().filter((b) => Boolean(b?.title));
    if (flat.length === 0) return null;

    // Prefer non-merch book titles when extracting canonical spelling
    const ordered = [
      ...flat.filter((b) => !isMerchTitle(b.title)),
      ...flat.filter((b) => isMerchTitle(b.title)),
    ];

    for (const book of ordered) {
      const span = extractCanonicalQuerySpan(query, book.title);
      if (span && normalizeAuthorText(span) !== literalQuery) {
        return span;
      }
    }

    return null;
  }

  /**
   * Runs existing fuzzyMatching AND phonetic matching additively across both queryTitle
   * and alternateTitle so cross-script/transliterated offers (e.g., Cyrillic "інтермецо"
   * vs Latin "Intermezzo") and series/typo matches are never dropped when a single
   * same-script offer matches. Deprioritizes non-book merch unless explicitly requested.
   */
  private matchBooksWithPhoneticFallback(
    queryTitle: string,
    booksByStore: IBookInfo[][],
    author?: string,
    alternateTitle?: string,
    rawUserQuery?: string,
  ): IBookInfo[] {
    const mergedByKey = new Map<string, IBookInfo>();

    const collect = (list: IBookInfo[]) => {
      for (const book of list) {
        if (!book?.link || !book?.title) continue;
        const key =
          this.canonicalizeOfferUrl(book.link) ||
          book.link.trim().toLowerCase();
        const existing = mergedByKey.get(key);
        if (!existing) {
          mergedByKey.set(key, book);
          continue;
        }
        const existingFormat = classifyOfferFormat(existing);
        const incomingFormat = classifyOfferFormat(book);
        const resolvedFormat = resolveFormatConflict(
          existingFormat,
          incomingFormat,
        );
        const resolvedFormatCode = canonicalFormatToCode(resolvedFormat);

        const existingSim = existing._titleSimilarity ?? 0;
        const incomingSim = book._titleSimilarity ?? 0;
        const shouldReplace =
          incomingSim > existingSim ||
          (incomingSim === existingSim &&
            !book.isCachedPrice &&
            Boolean(existing.isCachedPrice)) ||
          (incomingSim === existingSim &&
            Boolean(book.isCachedPrice) === Boolean(existing.isCachedPrice) &&
            existingFormat !== resolvedFormat &&
            incomingFormat === resolvedFormat);

        const base = shouldReplace ? { ...book } : { ...existing };
        const secondary = shouldReplace ? existing : book;
        base.format = resolvedFormatCode;
        base.publisher =
          normalizePublisherName(base.publisher) ??
          normalizePublisherName(secondary.publisher) ??
          null;
        if (!normalizeIsbn(base.isbn) && normalizeIsbn(secondary.isbn)) {
          base.isbn = normalizeIsbn(secondary.isbn);
        }
        if (!base.author && secondary.author) {
          base.author = secondary.author;
        }
        if (!base.id && secondary.id) {
          base.id = secondary.id;
        }
        mergedByKey.set(key, base);
      }
    };

    collect(
      fuzzyMatching(queryTitle, booksByStore as unknown as IBookInfo[], author),
    );

    if (alternateTitle && alternateTitle !== queryTitle) {
      collect(
        fuzzyMatching(
          alternateTitle,
          booksByStore as unknown as IBookInfo[],
          author,
        ),
      );
    }

    collect(matchBooksPhonetically(queryTitle, booksByStore, author));

    if (alternateTitle && alternateTitle !== queryTitle) {
      collect(matchBooksPhonetically(alternateTitle, booksByStore, author));
    }

    return applyMerchRankingPenalty(
      Array.from(mergedByKey.values()),
      rawUserQuery || queryTitle,
    );
  }

  private async resolveAndGroupBooksWithAliases(books: IBookInfo[]) {
    if (!books || books.length === 0) {
      return resolveAndGroupBooks(books);
    }

    const authorAliasMap =
      this.authorCatalog &&
      typeof this.authorCatalog.buildAuthorAliasMap === 'function'
        ? await this.authorCatalog.buildAuthorAliasMap(
            books.map((b) => b.author),
          )
        : undefined;

    // Only hit DB for ISBN->publisher inheritance when at least one ISBN offer still lacks publisher
    const isbnsMissingPublisher = books
      .filter((b) => !normalizePublisherName(b.publisher))
      .map((b) => normalizeIsbn(b.isbn))
      .filter((isbn): isbn is string => Boolean(isbn));

    const publisherByIsbn =
      isbnsMissingPublisher.length > 0 &&
      typeof this.booksRepository?.findPublishersByIsbns === 'function'
        ? await this.booksRepository.findPublishersByIsbns(
            isbnsMissingPublisher,
          )
        : undefined;

    const options: {
      authorAliasMap?: Map<string, number>;
      publisherByIsbn?: Map<string, string>;
    } = {};
    if (authorAliasMap && authorAliasMap.size > 0) {
      options.authorAliasMap = authorAliasMap;
    }
    if (publisherByIsbn && publisherByIsbn.size > 0) {
      options.publisherByIsbn = publisherByIsbn;
    }

    return resolveAndGroupBooks(
      books,
      Object.keys(options).length > 0 ? options : undefined,
    );
  }

  private buildSearchCacheKey(
    detectedIsbn: string | null,
    formattedQuery: string,
  ): string {
    return detectedIsbn
      ? `search:v1:${detectedIsbn}`
      : `search:v1:${formattedQuery}`;
  }

  private hasValidBookIds(groupedResults: IBookGroupResult[]): boolean {
    if (!Array.isArray(groupedResults) || groupedResults.length === 0) {
      return false;
    }
    for (const group of groupedResults) {
      for (const groupData of Object.values(group)) {
        const totalOffers =
          (groupData.books[1]?.length ?? 0) +
          (groupData.books[2]?.length ?? 0) +
          (groupData.books[3]?.length ?? 0);
        if (totalOffers === 0) {
          continue;
        }
        if (
          typeof groupData.id !== 'string' ||
          groupData.id.trim().length === 0
        ) {
          return false;
        }
      }
    }
    return true;
  }

  private async cacheSearchResponseIfValidIds(
    cacheKey: string | undefined,
    groupedResults: IBookGroupResult[],
  ): Promise<void> {
    if (!cacheKey || !this.hasValidBookIds(groupedResults)) {
      return;
    }
    try {
      await this.redisService.set(
        cacheKey,
        JSON.stringify(groupedResults),
        getSearchCacheTtlSeconds(),
      );
    } catch (error) {
      this.logger.warn(
        `Failed to cache search result in Redis: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private logSearchLatency(metrics: SearchLatencyMetrics): void {
    const totalMs = Date.now() - metrics.startedAt;
    const timedOutList = Array.from(metrics.timedOutStores);
    const slowestLabel =
      metrics.slowestStore !== null
        ? `${metrics.slowestStore}(${metrics.slowestStoreMs}ms)`
        : 'none';
    this.logger.log(
      `[SEARCH_LATENCY] query="${metrics.query}" cache_hit=${metrics.cacheHit} db_ms=${metrics.dbMs} fanout_ms=${metrics.fanoutMs} slowest_store=${slowestLabel} timed_out_stores=[${timedOutList.join(',')}] total_ms=${totalMs}`,
    );
  }

  private recordFanoutSummary(
    metrics: SearchLatencyMetrics,
    summary: MultiApiCallSummary,
  ): void {
    metrics.fanoutMs += summary.fanoutMs;
    if (
      summary.slowestStore &&
      summary.slowestStoreMs > metrics.slowestStoreMs
    ) {
      metrics.slowestStore = summary.slowestStore;
      metrics.slowestStoreMs = summary.slowestStoreMs;
    }
    for (const store of summary.timedOutStores) {
      metrics.timedOutStores.add(store);
    }
  }

  private recordSingleStoreLatency(
    metrics: SearchLatencyMetrics,
    storeName: string,
    latencyMs: number,
    timedOut: boolean,
  ): void {
    if (latencyMs > metrics.slowestStoreMs) {
      metrics.slowestStore = storeName;
      metrics.slowestStoreMs = latencyMs;
    }
    if (timedOut) {
      metrics.timedOutStores.add(storeName);
    }
  }

  private async measureDb<T>(
    metrics: SearchLatencyMetrics,
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    try {
      return await fn();
    } finally {
      metrics.dbMs += Date.now() - startedAt;
    }
  }

  /**
   * Moves heavy Prisma offer upserts, catalog indexing, and Redis cache warming off
   * the critical HTTP response path. Invokes saveBooks immediately (non-blocking)
   * and refreshes the search:v1:<query> Redis entry once canonical Book.id values exist.
   */
  private scheduleBackgroundPersistence(
    books: IBookInfo[],
    groupedResults: IBookGroupResult[],
    cacheKey: string,
    query?: string,
    isbn?: string,
  ): void {
    const liveBooks = books.filter((b) => !b.isCachedPrice);
    if (liveBooks.length === 0) {
      if (this.hasValidBookIds(groupedResults)) {
        void this.cacheSearchResponseIfValidIds(cacheKey, groupedResults);
      }
      return;
    }

    // Invoke saveBooks synchronously without awaiting on the critical response path
    let savePromise: Promise<unknown>;
    try {
      savePromise = Promise.resolve(
        this.booksRepository.saveBooks(liveBooks, null),
      );
    } catch (error) {
      this.logger.warn(
        `Background saveBooks failed to start: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    void savePromise
      .then(async (savedRows) => {
        await this.catalogCache.indexBooks(liveBooks, query, isbn);

        if (groupedResults.length === 0) {
          return;
        }

        const idByLink = new Map<string, number>();
        if (Array.isArray(savedRows)) {
          for (const row of savedRows as Array<{
            id?: number;
            link?: string;
          }>) {
            if (row?.link && typeof row.id === 'number') {
              idByLink.set(row.link, row.id);
              idByLink.set(row.link.trim(), row.id);
            }
          }
        }

        const hydrated =
          idByLink.size > 0
            ? this.applyBookIdsMap(groupedResults, idByLink)
            : await this.attachBookIds(groupedResults, {
                ensureMissing: false,
              });

        await this.cacheSearchResponseIfValidIds(cacheKey, hydrated);
      })
      .catch((error: unknown) => {
        this.logger.warn(
          `Background persistence/cache warming failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  private fireAndForgetSearchLog(
    result: IBookGroupResult[],
    telegramId: bigint,
    formattedQuery: string,
    rawBooks: IBookInfo[] | Array<{ link: string; similarity: number }>,
    upstreamFailure?: { allFailed: boolean; errorMessage?: string },
    servedFromCache: boolean = false,
    skipAnalytics: boolean = false,
  ): void {
    if (skipAnalytics) {
      return;
    }
    void this.handleSearchLog(
      result,
      telegramId,
      formattedQuery,
      rawBooks,
      upstreamFailure,
      servedFromCache,
      skipAnalytics,
    ).catch((error: unknown) => {
      this.logger.error(
        `Failed to log search: ${error instanceof Error ? error.message : String(error)}.`,
        error,
      );
    });
  }

  private triggerBackgroundCatalogRefresh(
    cacheKey: string,
    rawQuery: string,
  ): void {
    if (this.inFlightBackgroundRefreshes.has(cacheKey)) {
      return;
    }
    this.inFlightBackgroundRefreshes.add(cacheKey);
    void this.executeSearchWithMeta(BigInt(0), rawQuery, false, {
      skipAnalytics: true,
      bypassCache: true,
    })
      .catch((error: unknown) => {
        this.logger.warn(
          `Background refresh for "${rawQuery}" failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        this.inFlightBackgroundRefreshes.delete(cacheKey);
      });
  }

  private async getAuthorsBooks(
    authorBooks: IBookInfo[],
    query: string,
    remainingBudgetMs: number = getSearchFanoutBudgetMs(),
  ) {
    const authorsArray = authorBooks
      .map((book) => book.author)
      .filter((author): author is string => typeof author === 'string');

    const perStoreTimeout = Math.min(
      getStoreScraperTimeoutMs(),
      Math.max(300, remainingBudgetMs),
    );
    const { title } = getTitleWithoutAuthor(query, authorsArray);
    if (title.length === 0) {
      const bookTitles = authorBooks
        .map((book) => book.title)
        .filter((bookTitle) => bookTitle.length > 0);

      const allBooksArrays = await Promise.all(
        bookTitles.map(async (bookTitle) => {
          const result = await callMultipleAPIs(
            bookTitle,
            this.apiCalls,
            perStoreTimeout,
            this.circuitBreaker,
            remainingBudgetMs,
          );
          return this.matchBooksWithPhoneticFallback(bookTitle, result);
        }),
      );

      const allBooks = allBooksArrays.flat();
      return uniqifyBooks(allBooks);
    } else {
      const result = await callMultipleAPIs(
        title,
        this.apiCalls,
        perStoreTimeout,
        this.circuitBreaker,
        remainingBudgetMs,
      );
      const author = query.replace(title, '').trim();
      const fuzzyBooks = this.matchBooksWithPhoneticFallback(
        title,
        result,
        author,
      ).flat();
      return uniqifyBooks(fuzzyBooks);
    }
  }

  private async handleSearchLog(
    result: IBookGroupResult[],
    telegramId: bigint,
    formattedQuery: string,
    rawBooks: IBookInfo[] | Array<{ link: string; similarity: number }>,
    upstreamFailure?: { allFailed: boolean; errorMessage?: string },
    servedFromCache: boolean = false,
    skipAnalytics: boolean = false,
  ) {
    if (skipAnalytics) {
      return;
    }

    if (result.length === 0) {
      await this.searchLogService.logUnsuccessfulSearch(
        telegramId,
        formattedQuery,
        upstreamFailure?.allFailed
          ? {
              failed: true,
              errorMessage:
                upstreamFailure.errorMessage ||
                'All upstream bookstore providers failed or timed out',
            }
          : undefined,
      );
    } else {
      let booksWithSimilarity: Array<{ link: string; similarity: number }>;

      if (rawBooks.length > 0 && 'title' in rawBooks[0]) {
        booksWithSimilarity = (rawBooks as IBookInfo[]).map((book) => ({
          link: book.link,
          similarity: book._titleSimilarity || 0.0,
        }));
      } else {
        booksWithSimilarity = rawBooks as Array<{
          link: string;
          similarity: number;
        }>;
      }

      await this.searchLogService.logSearch(
        telegramId,
        formattedQuery,
        booksWithSimilarity,
        result,
        { resultCount: result.length, servedFromCache },
      );
    }
  }

  private applyBookIdsMap(
    groupedResults: IBookGroupResult[],
    idByLink: Map<string, number>,
  ): IBookGroupResult[] {
    return groupedResults.map((group) => {
      const enrichedGroup: IBookGroupResult = {};
      for (const [displayTitle, groupData] of Object.entries(group)) {
        const enrichedBooks: Record<1 | 2 | 3, IBookInfo[]> = {
          1: [],
          2: [],
          3: [],
        };
        const rawGroupOffers: IBookInfo[] = [];

        for (const formatType of [1, 2, 3] as const) {
          const formatBooks = groupData.books[formatType] || [];
          for (const book of formatBooks) {
            const resolvedNumericId = book.link
              ? (idByLink.get(book.link) ?? idByLink.get(book.link.trim()))
              : undefined;
            const resolvedId =
              resolvedNumericId !== undefined
                ? String(resolvedNumericId)
                : (book.id ?? null);
            rawGroupOffers.push({
              ...book,
              id: resolvedId,
              format: book.format || formatType,
            });
          }
        }

        const publisherEnriched = enrichPublishers(rawGroupOffers);
        const dedupedOffers = deduplicateOffersByCanonicalUrl(
          publisherEnriched,
        ).map((book) => {
          const normalized = normalizeOfferForResponse(book);
          const resolvedCode = canonicalFormatToCode(
            classifyOfferFormat(normalized),
          );
          return {
            ...normalized,
            format: resolvedCode,
          };
        });

        for (const normalized of dedupedOffers) {
          const resolvedCode = canonicalFormatToCode(
            classifyOfferFormat(normalized),
          );
          enrichedBooks[resolvedCode].push(normalized);
        }

        for (const formatType of [1, 2, 3] as const) {
          if (enrichedBooks[formatType].length > 1) {
            sortOffersByInStockPrice(enrichedBooks[formatType]);
          }
        }

        const primaryWithId = selectPrimaryOffer(
          dedupedOffers.filter((b) => Boolean(b.id)),
          displayTitle,
        );
        const groupId: string | null =
          groupData.id ?? primaryWithId?.id ?? null;

        enrichedGroup[displayTitle] = {
          ...groupData,
          id: groupId,
          books: enrichedBooks,
        };
      }
      return enrichedGroup;
    });
  }

  private collectCanonicalOffersMissingIds(
    groupedResults: IBookGroupResult[],
    idByLink: Map<string, number>,
  ): IBookInfo[] {
    const missing: IBookInfo[] = [];
    const seenLinks = new Set<string>();

    for (const group of groupedResults) {
      for (const [displayTitle, groupData] of Object.entries(group)) {
        const hasCardId =
          typeof groupData.id === 'string' && groupData.id.trim().length > 0;
        const groupOffers: IBookInfo[] = [];
        for (const formatType of [1, 2, 3] as const) {
          const formatBooks = groupData.books[formatType] || [];
          for (const book of formatBooks) {
            groupOffers.push({
              ...book,
              format: book.format || formatType,
            });
          }
        }
        if (groupOffers.length === 0) {
          continue;
        }

        const primaryOffer =
          selectPrimaryOffer(groupOffers, displayTitle) ??
          groupOffers.find((b) => Boolean(b.link));
        const primaryLink = primaryOffer?.link?.trim();

        const primaryHasId =
          Boolean(primaryOffer?.id) ||
          Boolean(
            primaryOffer?.link &&
            (idByLink.has(primaryOffer.link) ||
              (primaryLink ? idByLink.has(primaryLink) : false)),
          );
        const anyOfferHasId =
          hasCardId ||
          primaryHasId ||
          groupOffers.some(
            (b) =>
              Boolean(b.id) ||
              Boolean(
                b.link && (idByLink.has(b.link) || idByLink.has(b.link.trim())),
              ),
          );

        // If the card lacks any persisted Book.id (or its primary canonical offer lacks one),
        // persist the canonical primary offer synchronously (~15-30ms batched) so Book.id is non-null on first search.
        if (
          (!anyOfferHasId || !primaryHasId) &&
          primaryOffer &&
          primaryLink &&
          !seenLinks.has(primaryLink)
        ) {
          seenLinks.add(primaryLink);
          missing.push(primaryOffer);
        }
      }
    }

    return missing;
  }

  private async attachBookIds(
    groupedResults: IBookGroupResult[],
    options?: { ensureMissing?: boolean },
  ): Promise<IBookGroupResult[]> {
    if (groupedResults.length === 0) {
      return groupedResults;
    }

    const allLinks = this.extractBookLinks(groupedResults);
    let idByLink = new Map<string, number>();
    if (
      allLinks.length > 0 &&
      typeof this.booksRepository.findBookIdsByLinks === 'function'
    ) {
      try {
        idByLink = await this.booksRepository.findBookIdsByLinks(allLinks);
      } catch (error) {
        this.logger.warn(
          `Failed to look up book IDs by link: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const shouldEnsureMissing = options?.ensureMissing !== false;
    if (
      shouldEnsureMissing &&
      typeof this.booksRepository.ensureBookIds === 'function'
    ) {
      const missingCanonicalOffers = this.collectCanonicalOffersMissingIds(
        groupedResults,
        idByLink,
      );
      if (missingCanonicalOffers.length > 0) {
        try {
          const ensuredIds = await this.booksRepository.ensureBookIds(
            missingCanonicalOffers,
          );
          for (const [link, id] of ensuredIds.entries()) {
            idByLink.set(link, id);
          }
        } catch (error) {
          this.logger.warn(
            `Failed to persist canonical book IDs on critical path: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    return this.applyBookIdsMap(groupedResults, idByLink);
  }

  async searchBook(
    telegramId: bigint,
    query: string,
    options: ExecuteSearchOptions = {},
  ): Promise<IBookGroupResult[]> {
    const rateLimitKey = `search_limit:${telegramId}`;
    const limitParams = [rateLimitKey, 20, 60] as const;
    const isAllowed = await this.redisService.checkRateLimit(...limitParams);

    if (!isAllowed) {
      const remaining = await this.redisService.getRemainingRequests(
        ...limitParams,
      );
      this.logger.warn(
        `Rate limit exceeded for user ${telegramId}. Remaining: ${remaining}`,
      );
      throw new HttpException(
        `Rate limit exceeded. Remaining: ${remaining}`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const outcome = await this.executeSearchWithMeta(
      telegramId,
      query,
      false,
      options,
    );
    if (outcome.fromResponseCache && outcome.hasBookIds) {
      return outcome.results;
    }

    const enriched = await this.attachBookIds(outcome.results, {
      ensureMissing: !outcome.fromResponseCache,
    });
    if (outcome.cacheKey && enriched.length > 0) {
      if (this.hasValidBookIds(enriched)) {
        void this.cacheSearchResponseIfValidIds(outcome.cacheKey, enriched);
      } else {
        this.logger.warn(
          `Skipping Redis cache write for "${outcome.cacheKey}" — one or more book cards are missing canonical Book.id`,
        );
      }
    }
    return enriched;
  }

  private async executeSearch(
    telegramId: bigint,
    rawQuery: string,
    isLayoutRetry: boolean,
    options: ExecuteSearchOptions = {},
  ): Promise<IBookGroupResult[]> {
    const outcome = await this.executeSearchWithMeta(
      telegramId,
      rawQuery,
      isLayoutRetry,
      options,
    );
    return outcome.results;
  }

  private async executeSearchWithMeta(
    telegramId: bigint,
    rawQuery: string,
    isLayoutRetry: boolean,
    options: ExecuteSearchOptions = {},
  ): Promise<ExecuteSearchWithMetaResult> {
    const startTime = Date.now();
    const skipAnalytics = Boolean(options.skipAnalytics);
    const bypassCache = Boolean(options.bypassCache);
    const normalized = QueryNormalizer.normalize(rawQuery);
    const detectedIsbn = normalized.isbn;
    const probablyIsbn = Boolean(detectedIsbn);

    const metrics: SearchLatencyMetrics = {
      query: rawQuery,
      startedAt: startTime,
      cacheHit: false,
      dbMs: 0,
      fanoutMs: 0,
      slowestStore: null,
      slowestStoreMs: -1,
      timedOutStores: new Set<string>(),
    };

    let formattedQuery = normalized.cleaned;
    if (!probablyIsbn && formattedQuery && this.synonymsService) {
      const synonymMatch = await this.measureDb(metrics, () =>
        this.synonymsService!.resolveSynonym(formattedQuery),
      );
      if (synonymMatch.appliedSynonym) {
        this.logger.log(
          `[SYNONYM APPLIED] "${synonymMatch.appliedSynonym.source_term}" -> "${synonymMatch.appliedSynonym.target_term}" (query: "${formattedQuery}" -> "${synonymMatch.rewrittenQuery}")`,
        );
        formattedQuery = synonymMatch.rewrittenQuery;
      }
    }

    if (!formattedQuery) {
      this.logSearchLatency(metrics);
      return { results: [], normalizedQuery: '' };
    }

    metrics.query = formattedQuery;
    const cacheKey = this.buildSearchCacheKey(detectedIsbn, formattedQuery);
    this.logger.log(`[SEARCH START] Key: ${cacheKey}`);

    // 1. Fast Redis response cache check FIRST (zero PostgreSQL / store calls on warm hit)
    if (!bypassCache) {
      let cached: string | null = null;
      try {
        cached = await this.redisService.get(cacheKey);
      } catch (error) {
        this.logger.error(
          `Failed to retrieve from Redis. Proceeding without cache.`,
          error instanceof Error ? error.message : String(error),
        );
      }

      if (cached) {
        try {
          const cachedResult = JSON.parse(cached) as IBookGroupResult[];
          if (Array.isArray(cachedResult) && cachedResult.length > 0) {
            const hasBookIds = this.hasValidBookIds(cachedResult);
            metrics.cacheHit = true;

            if (!skipAnalytics) {
              const booksFromCache = this.extractBookLinks(cachedResult).map(
                (link) => ({
                  link,
                  similarity: 0.0,
                }),
              );
              this.fireAndForgetSearchLog(
                cachedResult,
                telegramId,
                formattedQuery,
                booksFromCache,
                undefined,
                true,
                skipAnalytics,
              );
            }

            this.logSearchLatency(metrics);
            return {
              results: cachedResult,
              normalizedQuery: formattedQuery,
              fromResponseCache: true,
              hasBookIds,
              cacheKey,
            };
          }
        } catch (error) {
          this.logger.warn(
            `Failed to parse cached search response for ${cacheKey}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    const perStoreTimeoutMs = getStoreScraperTimeoutMs();
    const overallFanoutBudgetMs = getSearchFanoutBudgetMs();
    let fanoutWindowStart: number | null = null;
    const getRemainingFanoutBudgetMs = (): number => {
      if (fanoutWindowStart === null) {
        fanoutWindowStart = Date.now();
        return overallFanoutBudgetMs;
      }
      return Math.max(
        0,
        overallFanoutBudgetMs - (Date.now() - fanoutWindowStart),
      );
    };

    // 2. Direct ISBN Search Pipeline (Local DB & ISBN cache FIRST -> multi-store fan-out by ISBN + title/author)
    if (probablyIsbn && detectedIsbn) {
      const localIsbn = await this.measureDb(metrics, () =>
        typeof this.catalogCache.findBooksByIsbn === 'function'
          ? this.catalogCache.findBooksByIsbn(detectedIsbn)
          : Promise.resolve({ fresh: [], all: [] }),
      );
      const resolvedFromLocalDb = localIsbn.all.length > 0;
      let resolvedTitle = localIsbn.resolvedTitle;
      let resolvedAuthor = localIsbn.resolvedAuthor;

      const exactIsbnCandidates: IsbnOfferCandidate[] = localIsbn.fresh.map(
        (book) => ({
          book,
          priority: 2,
          isLive: false,
        }),
      );
      const titleMatchedCandidates: IsbnOfferCandidate[] = [];
      const fallbackCandidates: IsbnOfferCandidate[] = [];
      const alreadyQueriedByIsbn = new Set<string>();
      const failedStores: string[] = [];
      let liveStoresAttempted = 0;
      let liveStoresSucceeded = 0;

      // 2a. Unknown locally -> resolve canonical {title, author} via Yakaboo + direct store ISBN search in parallel
      if (!resolvedFromLocalDb) {
        const nonYakabooCalls = this.apiCalls.filter(
          (c) => c.name !== 'Yakaboo',
        );
        const remainingBudget = getRemainingFanoutBudgetMs();
        const [yakabooIsbnOutcome, directIsbnSummary] = await Promise.all([
          this.safeYakabooLookup(
            'ISBN',
            () => this.yakabooApiService.searchByIsbn(detectedIsbn),
            Math.min(perStoreTimeoutMs, Math.max(300, remainingBudget)),
          ),
          callMultipleAPIsWithMeta(
            detectedIsbn,
            nonYakabooCalls,
            perStoreTimeoutMs,
            this.circuitBreaker,
            remainingBudget,
          ),
        ]);

        this.recordFanoutSummary(metrics, directIsbnSummary);
        this.recordSingleStoreLatency(
          metrics,
          'Yakaboo',
          yakabooIsbnOutcome.latencyMs,
          yakabooIsbnOutcome.timedOut,
        );

        alreadyQueriedByIsbn.add('Yakaboo');
        liveStoresAttempted += 1 + nonYakabooCalls.length;
        if (!yakabooIsbnOutcome.failed) {
          liveStoresSucceeded += 1;
        } else {
          failedStores.push('Yakaboo');
        }
        liveStoresSucceeded += directIsbnSummary.healthyStoreCount;
        failedStores.push(...directIsbnSummary.failedStores);

        const initialIsbnBooks: IBookInfo[] = [...yakabooIsbnOutcome.books];
        for (const outcome of directIsbnSummary.outcomes) {
          alreadyQueriedByIsbn.add(outcome.name);
          if (outcome.books.length > 0) {
            initialIsbnBooks.push(...outcome.books);
          }
        }

        const firstExactBook = initialIsbnBooks.find(
          (b) => normalizeIsbn(b.isbn) === detectedIsbn && Boolean(b.title),
        );
        const firstAnyBook = initialIsbnBooks.find((b) => Boolean(b.title));
        resolvedTitle =
          firstExactBook?.title ?? firstAnyBook?.title ?? resolvedTitle;
        resolvedAuthor =
          firstExactBook?.author ??
          initialIsbnBooks.find((b) => Boolean(b.author && b.author.trim()))
            ?.author ??
          resolvedAuthor;

        const initialNoIsbnBooks: IBookInfo[] = [];
        for (const book of initialIsbnBooks) {
          const bookIsbn = normalizeIsbn(book.isbn);
          if (bookIsbn && bookIsbn !== detectedIsbn) {
            continue;
          }
          if (bookIsbn === detectedIsbn) {
            exactIsbnCandidates.push({
              book,
              priority: 3,
              isLive: true,
            });
          } else {
            initialNoIsbnBooks.push(book);
          }
        }

        if (initialNoIsbnBooks.length > 0) {
          const verifiedInitial = resolvedTitle
            ? this.matchBooksWithPhoneticFallback(
                resolvedTitle,
                [initialNoIsbnBooks],
                resolvedAuthor,
              )
            : initialNoIsbnBooks;
          for (const book of verifiedInitial) {
            titleMatchedCandidates.push({
              book,
              priority: 2,
              isLive: true,
            });
          }
        }
      }

      // 2b. Gather fresh cached offers by resolved title + author (catches stores cached without ISBN)
      if (resolvedTitle) {
        const freshTitleBooks =
          await this.catalogCache.findFreshBooks(resolvedTitle);
        if (freshTitleBooks.length > 0) {
          const compatibleFreshTitle = freshTitleBooks.filter((book) => {
            const bookIsbn = normalizeIsbn(book.isbn);
            return !bookIsbn || bookIsbn === detectedIsbn;
          });
          if (compatibleFreshTitle.length > 0) {
            const matchedFreshTitle = this.matchBooksWithPhoneticFallback(
              resolvedTitle,
              [compatibleFreshTitle],
              resolvedAuthor,
            );
            for (const book of matchedFreshTitle) {
              titleMatchedCandidates.push({
                book,
                priority: 1,
                isLive: false,
              });
            }
          }
        }
      }

      // 2c. Fan out across all enabled bookstores missing a fresh/exact offer.
      //     When ISBN was resolved from local DB, skip Yakaboo to keep Yakaboo strictly as fallback.
      const eligibleStores = resolvedFromLocalDb
        ? this.apiCalls.filter((c) => c.name !== 'Yakaboo')
        : this.apiCalls;

      const coveredBooks = [
        ...exactIsbnCandidates.map((c) => c.book),
        ...titleMatchedCandidates.map((c) => c.book),
      ];

      const missingStores = eligibleStores.filter(
        (storeCall) =>
          !coveredBooks.some((book) =>
            this.matchesStoreName(book.store, storeCall.name),
          ),
      );

      // 2d. For each missing store, try ISBN search first (if not yet queried), then fall back to resolved title
      if (missingStores.length > 0 && getRemainingFanoutBudgetMs() >= 250) {
        const fanout2dStartedAt = Date.now();
        const fanOutResults = await Promise.all(
          missingStores.map(async (storeCall) => {
            let storeFailed = false;
            let storeSucceeded = false;
            const storeExactMatches: IBookInfo[] = [];
            const storeVerifiedTitleMatches: IBookInfo[] = [];
            const storeTitleFallbackRaw: IBookInfo[] = [];

            if (!alreadyQueriedByIsbn.has(storeCall.name)) {
              const remainingForIsbn = getRemainingFanoutBudgetMs();
              if (remainingForIsbn >= 250) {
                const isbnRes = await this.callSingleStoreWithTimeout(
                  storeCall,
                  detectedIsbn,
                  Math.min(perStoreTimeoutMs, remainingForIsbn),
                );
                this.recordSingleStoreLatency(
                  metrics,
                  storeCall.name,
                  isbnRes.latencyMs,
                  isbnRes.timedOut,
                );
                if (isbnRes.ok) {
                  storeSucceeded = true;
                  const noIsbnFromIsbnQuery: IBookInfo[] = [];
                  for (const book of isbnRes.books) {
                    const bookIsbn = normalizeIsbn(book.isbn);
                    if (bookIsbn === detectedIsbn) {
                      storeExactMatches.push(book);
                    } else if (!bookIsbn) {
                      noIsbnFromIsbnQuery.push(book);
                    }
                  }

                  if (
                    storeExactMatches.length === 0 &&
                    noIsbnFromIsbnQuery.length > 0
                  ) {
                    const matchedFromIsbnQuery = resolvedTitle
                      ? this.matchBooksWithPhoneticFallback(
                          resolvedTitle,
                          [noIsbnFromIsbnQuery],
                          resolvedAuthor,
                        )
                      : noIsbnFromIsbnQuery;
                    storeVerifiedTitleMatches.push(...matchedFromIsbnQuery);
                  }
                } else {
                  storeFailed = true;
                }
              }
            }

            if (
              storeExactMatches.length === 0 &&
              storeVerifiedTitleMatches.length === 0 &&
              resolvedTitle
            ) {
              const remainingForTitle = getRemainingFanoutBudgetMs();
              if (remainingForTitle >= 250) {
                const titleRes = await this.callSingleStoreWithTimeout(
                  storeCall,
                  resolvedTitle,
                  Math.min(perStoreTimeoutMs, remainingForTitle),
                );
                this.recordSingleStoreLatency(
                  metrics,
                  storeCall.name,
                  titleRes.latencyMs,
                  titleRes.timedOut,
                );
                if (titleRes.ok) {
                  storeSucceeded = true;
                  storeFailed = false;
                  for (const book of titleRes.books) {
                    const bookIsbn = normalizeIsbn(book.isbn);
                    if (bookIsbn && bookIsbn !== detectedIsbn) {
                      continue;
                    }
                    if (bookIsbn === detectedIsbn) {
                      storeExactMatches.push(book);
                    } else {
                      storeTitleFallbackRaw.push(book);
                    }
                  }
                } else if (!storeSucceeded) {
                  storeFailed = true;
                }
              }
            }

            return {
              storeName: storeCall.name,
              storeSucceeded,
              storeFailed,
              storeExactMatches,
              storeVerifiedTitleMatches,
              storeTitleFallbackRaw,
            };
          }),
        );
        metrics.fanoutMs += Date.now() - fanout2dStartedAt;

        const titleFallbackBuckets: IBookInfo[][] = [];
        for (const res of fanOutResults) {
          liveStoresAttempted += 1;
          if (res.storeSucceeded) {
            liveStoresSucceeded += 1;
          } else if (res.storeFailed) {
            failedStores.push(res.storeName);
          }

          for (const book of res.storeExactMatches) {
            exactIsbnCandidates.push({
              book,
              priority: 3,
              isLive: true,
            });
          }

          for (const book of res.storeVerifiedTitleMatches) {
            titleMatchedCandidates.push({
              book,
              priority: 2,
              isLive: true,
            });
          }

          if (res.storeTitleFallbackRaw.length > 0) {
            titleFallbackBuckets.push(res.storeTitleFallbackRaw);
          }
        }

        if (titleFallbackBuckets.length > 0) {
          const matchedTitleLive = resolvedTitle
            ? this.matchBooksWithPhoneticFallback(
                resolvedTitle,
                titleFallbackBuckets,
                resolvedAuthor,
              )
            : uniqifyBooks(titleFallbackBuckets.flat());

          for (const book of matchedTitleLive) {
            const bookIsbn = normalizeIsbn(book.isbn);
            if (bookIsbn && bookIsbn !== detectedIsbn) {
              continue;
            }
            titleMatchedCandidates.push({
              book,
              priority: 1,
              isLive: true,
            });
          }
        }
      }

      // 2e. Merge stale cached fallback for failed stores or stale local ISBN rows
      const uniqueFailedStores = Array.from(new Set(failedStores));
      const staleForFailed =
        uniqueFailedStores.length > 0
          ? await this.catalogCache.findFallbackForStores(
              resolvedTitle || formattedQuery,
              uniqueFailedStores,
              detectedIsbn,
            )
          : [];

      for (const book of [...localIsbn.all, ...staleForFailed]) {
        const bookIsbn = normalizeIsbn(book.isbn);
        if (bookIsbn && bookIsbn !== detectedIsbn) {
          continue;
        }
        fallbackCandidates.push({
          book,
          priority: 0,
          isLive: false,
        });
      }

      // 2f. Deduplicate per (store, canonicalUrl) prioritizing exact ISBN matches & attach known ISBN
      const deduped = this.dedupeIsbnOffers(
        [
          ...exactIsbnCandidates,
          ...titleMatchedCandidates,
          ...fallbackCandidates,
        ],
        detectedIsbn,
      );

      let finalBooks = deduped.books;
      const liveBooksToPersist = deduped.liveBooks;

      if (finalBooks.length === 0) {
        const anyCached = await this.catalogCache.findAnyCachedBooks(
          formattedQuery,
          detectedIsbn,
        );
        if (anyCached.length > 0) {
          finalBooks = uniqifyBooks(anyCached);
        }
      }

      const endTime = Date.now();
      this.logger.log(
        `[ISBN FAN-OUT] ISBN=${detectedIsbn}, local=${resolvedFromLocalDb}, offers=${finalBooks.length}, liveNew=${liveBooksToPersist.length}, elapsed=${endTime - startTime}ms`,
      );

      const allStoresFailed =
        liveStoresAttempted > 0 &&
        liveStoresSucceeded === 0 &&
        finalBooks.length === 0;

      const result = await this.measureDb(metrics, () =>
        this.resolveAndGroupBooksWithAliases(finalBooks),
      );

      this.scheduleBackgroundPersistence(
        liveBooksToPersist,
        result,
        cacheKey,
        resolvedTitle || formattedQuery,
        detectedIsbn,
      );

      const servedFromCache =
        liveBooksToPersist.length === 0 && finalBooks.length > 0;

      this.fireAndForgetSearchLog(
        result,
        telegramId,
        formattedQuery,
        finalBooks,
        { allFailed: allStoresFailed },
        servedFromCache,
        skipAnalytics,
      );
      this.logSearchLatency(metrics);
      return {
        results: result,
        normalizedQuery: formattedQuery,
        fromResponseCache: false,
        cacheKey,
      };
    }

    // 3. Local Author Resolution BEFORE external calls
    const localAuthor = this.authorCatalog
      ? await this.measureDb(metrics, () =>
          this.authorCatalog!.resolveAuthorFromQuery(formattedQuery),
        )
      : null;

    // 3b. Dedicated Author-Only Search Path (with Author-vs-Title Collision Protection!)
    //     Before locking into author-only mode, check whether the query ALSO has strong title
    //     matches by other authors (e.g. "гаррі поттер" matching J.K. Rowling's books vs.
    //     legal historian Harry Potter). If strong title matches exist, do NOT hijack the search:
    //     fall through to title search and rank dominant title matches above the author collision.
    let escapedAuthorOnlyCollision = false;
    let authorCollisionCarryoverBooks: IBookInfo[] = [];
    let preFetchedTitleCollisionBooks: IBookInfo[] = [];

    if (localAuthor?.isAuthorOnly) {
      const allowMerch = queryExplicitlyRequestsMerch(formattedQuery);
      const [rawAuthorDbBooks, localTitleMeta] = await Promise.all([
        this.catalogCache.findBooksByAuthor(
          localAuthor.author,
          localAuthor.authorId,
        ),
        typeof this.catalogCache.findLocalMatchMetadata === 'function'
          ? this.catalogCache.findLocalMatchMetadata(formattedQuery)
          : Promise.resolve({ books: [] as IBookInfo[] }),
      ]);

      const authorDbBooks = rawAuthorDbBooks.filter(
        (b) =>
          !b.author ||
          this.matchesCanonicalAuthor(
            b.author,
            localAuthor.author,
            localAuthor.matchedAlias,
          ),
      );

      const localTitleCollisionBooks = (localTitleMeta.books || []).filter(
        (book) =>
          this.isStrongTitleCollisionMatch(
            book,
            formattedQuery,
            localAuthor.author,
            localAuthor.matchedAlias,
            allowMerch,
          ),
      );

      const authorDbSignal = this.computeSearchSignalStrength(
        authorDbBooks,
        allowMerch,
      );
      const localTitleSignal = this.computeSearchSignalStrength(
        localTitleCollisionBooks,
        allowMerch,
      );

      const hasLocalTitleCollision =
        localTitleCollisionBooks.length > 0 &&
        (localTitleSignal >= authorDbSignal ||
          (localTitleCollisionBooks.length >= 2 &&
            localTitleSignal >= authorDbSignal * 0.5));

      if (hasLocalTitleCollision) {
        this.logger.log(
          `[AUTHOR/TITLE COLLISION] Query "${formattedQuery}" matched author "${localAuthor.author}" (signal=${authorDbSignal}) AND ${localTitleCollisionBooks.length} title books (signal=${localTitleSignal}). Switching to title-first merged search.`,
        );
        escapedAuthorOnlyCollision = true;
        authorCollisionCarryoverBooks = authorDbBooks.map((book) => ({
          ...book,
          _titleSimilarity: 0.45,
        }));
      } else {
        const freshAuthorDbBooks = authorDbBooks.filter(
          (b) => !b.isCachedPrice,
        );
        const freshAuthorStores = new Set(
          freshAuthorDbBooks
            .map((b) => (b.store || '').trim().toLowerCase())
            .filter(Boolean),
        );

        let liveAuthorResults: IBookInfo[] = [];
        let liveTitleCollisionBooks: IBookInfo[] = [];
        const needsLiveFanOut =
          freshAuthorDbBooks.length < 3 || freshAuthorStores.size < 2;

        if (needsLiveFanOut) {
          const authorStoreSummary = await callMultipleAPIsWithMeta(
            localAuthor.author,
            this.apiCalls,
            perStoreTimeoutMs,
            this.circuitBreaker,
            getRemainingFanoutBudgetMs(),
          );
          this.recordFanoutSummary(metrics, authorStoreSummary);

          const rawLiveBooks = authorStoreSummary.resultsByStore.flat();
          liveAuthorResults = rawLiveBooks.filter((book) =>
            this.matchesCanonicalAuthor(
              book.author,
              localAuthor.author,
              localAuthor.matchedAlias,
            ),
          );
          liveTitleCollisionBooks = rawLiveBooks.filter((book) =>
            this.isStrongTitleCollisionMatch(
              book,
              formattedQuery,
              localAuthor.author,
              localAuthor.matchedAlias,
              allowMerch,
            ),
          );
        }

        const dedupedAuthorMap = new Map<string, IBookInfo>();
        const addAuthorOffer = (book: IBookInfo) => {
          if (!book?.link || !book?.title) return;
          const key =
            this.canonicalizeOfferUrl(book.link) ||
            book.link.trim().toLowerCase();
          const existing = dedupedAuthorMap.get(key);
          if (!existing || (!book.isCachedPrice && existing.isCachedPrice)) {
            dedupedAuthorMap.set(key, book);
          }
        };

        // Live offers first, then local DB books (linked via BookAuthor / author field)
        for (const book of liveAuthorResults) {
          addAuthorOffer(book);
        }
        for (const book of authorDbBooks) {
          addAuthorOffer(book);
        }

        const combinedAuthorOffers = Array.from(dedupedAuthorMap.values());

        // If the resolved author is in a different script (e.g. Cyrillic "гаррі поттер" -> Latin "Harry Potter")
        // and deduplicated author offers are sparse, probe live stores with the user's cleaned query
        // so an obscure foreign author never hides dominant local-script titles/series.
        const isCrossScriptAuthor =
          hasLatinCharacters(localAuthor.author) !==
          hasLatinCharacters(formattedQuery);
        const remainingAfterAuthor = getRemainingFanoutBudgetMs();
        if (
          isCrossScriptAuthor &&
          liveTitleCollisionBooks.length === 0 &&
          combinedAuthorOffers.length <= 4 &&
          remainingAfterAuthor >= 300
        ) {
          const titleProbeSummary = await callMultipleAPIsWithMeta(
            formattedQuery,
            this.apiCalls,
            perStoreTimeoutMs,
            this.circuitBreaker,
            remainingAfterAuthor,
          );
          this.recordFanoutSummary(metrics, titleProbeSummary);
          const rawProbeBooks = titleProbeSummary.resultsByStore.flat();
          liveTitleCollisionBooks = rawProbeBooks.filter((book) =>
            this.isStrongTitleCollisionMatch(
              book,
              formattedQuery,
              localAuthor.author,
              localAuthor.matchedAlias,
              allowMerch,
            ),
          );
        }

        const combinedTitleCollision = [
          ...liveTitleCollisionBooks,
          ...localTitleCollisionBooks,
        ];
        const totalAuthorSignal = this.computeSearchSignalStrength(
          combinedAuthorOffers,
          allowMerch,
        );
        const totalTitleSignal = this.computeSearchSignalStrength(
          combinedTitleCollision,
          allowMerch,
        );

        const hasLiveTitleCollision =
          combinedTitleCollision.length > 0 &&
          (totalTitleSignal >= totalAuthorSignal ||
            (combinedTitleCollision.length >= 2 &&
              totalTitleSignal >= totalAuthorSignal * 0.5));

        if (hasLiveTitleCollision) {
          this.logger.log(
            `[AUTHOR/TITLE COLLISION] Live probe for "${formattedQuery}" found ${combinedTitleCollision.length} title books (signal=${totalTitleSignal}) vs author "${localAuthor.author}" (signal=${totalAuthorSignal}). Switching to title-first merged search.`,
          );
          escapedAuthorOnlyCollision = true;
          authorCollisionCarryoverBooks = combinedAuthorOffers.map((book) => ({
            ...book,
            _titleSimilarity: 0.45,
          }));
          preFetchedTitleCollisionBooks = liveTitleCollisionBooks;
        } else {
          const scoredAuthorBooks = applyMerchRankingPenalty(
            combinedAuthorOffers.map((book) => ({
              ...book,
              _titleSimilarity:
                !allowMerch && isMerchTitle(book.title) ? 0.4 : 0.85,
            })),
            formattedQuery,
          );

          if (scoredAuthorBooks.length > 0) {
            const result = await this.measureDb(metrics, () =>
              this.resolveAndGroupBooksWithAliases(scoredAuthorBooks),
            );
            if (liveAuthorResults.length > 0) {
              this.scheduleBackgroundPersistence(
                scoredAuthorBooks,
                result,
                cacheKey,
                localAuthor.author,
              );
            }
            this.fireAndForgetSearchLog(
              result,
              telegramId,
              formattedQuery,
              scoredAuthorBooks,
              undefined,
              liveAuthorResults.length === 0,
              skipAnalytics,
            );
            this.logSearchLatency(metrics);
            return {
              results: result,
              normalizedQuery: formattedQuery,
              fromResponseCache: false,
              cacheKey,
            };
          }
        }
      }
    }

    const effectiveLocalAuthor = escapedAuthorOnlyCollision
      ? null
      : localAuthor;
    const effectiveTitleQuery = effectiveLocalAuthor?.title || formattedQuery;
    const effectiveAuthor = effectiveLocalAuthor?.author;

    // 4. Fresh Catalog Cache Hit (exact + phonetic + pg_trgm)
    //    Only short-circuit immediately on an exact same-script non-merch cache hit
    //    WITH sufficient store coverage (either a fresh full-query snapshot in Redis or >= 3 fresh stores
    //    and no additional uncovered stale stores in DB). Partial DB hits (e.g. 1-2 fresh rows)
    //    carry forward while still running multi-store live fan-out so edition/store recall matches author search.
    const hasCoverageHelper =
      typeof this.catalogCache.findCatalogCoverage === 'function';
    const catalogCoverage = hasCoverageHelper
      ? await this.measureDb(metrics, () =>
          this.catalogCache.findCatalogCoverage(effectiveTitleQuery),
        )
      : null;
    const freshCatalogBooks = catalogCoverage
      ? catalogCoverage.fresh
      : await this.measureDb(metrics, () =>
          this.catalogCache.findFreshBooks(effectiveTitleQuery),
        );
    let freshCarryoverBooks: IBookInfo[] = [];
    let staleCatalogCarryover: IBookInfo[] = [];

    if (freshCatalogBooks.length > 0) {
      const matchedCatalog = this.matchBooksWithPhoneticFallback(
        effectiveTitleQuery,
        [freshCatalogBooks],
        effectiveAuthor,
        undefined,
        formattedQuery,
      );

      if (matchedCatalog.length > 0) {
        const allowMerchQuery = queryExplicitlyRequestsMerch(formattedQuery);
        const nonMerchFresh = matchedCatalog.filter(
          (book) => !isMerchTitle(book.title),
        );
        const hasNonMerchFresh = nonMerchFresh.length > 0;
        const canonicalFromFresh = this.discoverCanonicalQueryFromResults(
          effectiveTitleQuery,
          [matchedCatalog],
        );

        let hasSufficientStoreCoverage = true;
        let hasUncoveredStaleOffers = false;
        if (catalogCoverage) {
          const matchedAllCatalog = this.matchBooksWithPhoneticFallback(
            effectiveTitleQuery,
            [catalogCoverage.all],
            effectiveAuthor,
            undefined,
            formattedQuery,
          );
          staleCatalogCarryover = matchedAllCatalog.filter((b) =>
            Boolean(b.isCachedPrice),
          );

          const freshStoreSet = new Set(
            (allowMerchQuery ? matchedCatalog : nonMerchFresh)
              .map((b) => (b.store || '').trim().toLowerCase())
              .filter(Boolean),
          );
          const allNonMerch = allowMerchQuery
            ? matchedAllCatalog
            : matchedAllCatalog.filter((b) => !isMerchTitle(b.title));
          const allStoreSet = new Set(
            allNonMerch
              .map((b) => (b.store || '').trim().toLowerCase())
              .filter(Boolean),
          );

          hasUncoveredStaleOffers =
            allStoreSet.size > freshStoreSet.size ||
            allNonMerch.length >
              (allowMerchQuery ? matchedCatalog.length : nonMerchFresh.length);

          // High-confidence DB fast-path: skip live fan-out whenever >= 3 distinct stores
          // have fresh offers (within FRESH_OFFER_TTL_HOURS) or a fresh query snapshot exists.
          hasSufficientStoreCoverage =
            catalogCoverage.hasFreshQuerySnapshot || freshStoreSet.size >= 3;
        }

        const canServeFromCacheOnly =
          !canonicalFromFresh &&
          (hasNonMerchFresh || allowMerchQuery) &&
          hasSufficientStoreCoverage;

        if (canServeFromCacheOnly) {
          const finalCachedBooks = this.appendAuthorCollisionCarryover(
            matchedCatalog,
            authorCollisionCarryoverBooks,
          );
          const catalogGrouped = await this.measureDb(metrics, () =>
            this.resolveAndGroupBooksWithAliases(finalCachedBooks),
          );
          if (catalogGrouped.length > 0) {
            this.logger.log(
              `[CATALOG CACHE HIT] Serving ${finalCachedBooks.length} fresh catalog matches for "${formattedQuery}"`,
            );
            this.fireAndForgetSearchLog(
              catalogGrouped,
              telegramId,
              formattedQuery,
              finalCachedBooks,
              undefined,
              true,
              skipAnalytics,
            );
            if (hasUncoveredStaleOffers && !skipAnalytics && !bypassCache) {
              this.triggerBackgroundCatalogRefresh(cacheKey, rawQuery);
            }
            this.logSearchLatency(metrics);
            return {
              results: catalogGrouped,
              normalizedQuery: formattedQuery,
              fromResponseCache: false,
              cacheKey,
            };
          }
        } else {
          freshCarryoverBooks = matchedCatalog;
        }
      }
    }

    // 5. Local DB metadata resolution (resolves local ISBN or canonical cross-script/corrected spelling)
    const localMeta =
      typeof this.catalogCache.findLocalMatchMetadata === 'function'
        ? await this.measureDb(metrics, () =>
            this.catalogCache.findLocalMatchMetadata(
              effectiveTitleQuery,
              effectiveAuthor,
            ),
          )
        : { books: [] };

    const discoveredFromFresh = this.discoverCanonicalQueryFromResults(
      effectiveTitleQuery,
      [freshCarryoverBooks],
    );

    this.logger.log(
      `[CACHE MISS] Key: ${cacheKey}. LocalAuthor=${effectiveAuthor ?? 'none'}, LocalIsbn=${localMeta.isbn ?? 'none'}, CanonicalQuery=${localMeta.correctedQuery ?? discoveredFromFresh ?? 'none'}. Running parallel query across ${this.apiCalls.length} bookstores.`,
    );

    // 6. Branch A: Local Author + Title split locally (e.g., "коцюбинський інтермецо" -> author + "інтермецо")
    if (effectiveLocalAuthor && !effectiveLocalAuthor.isAuthorOnly) {
      let canonicalTitleQuery =
        localMeta.correctedQuery ||
        localMeta.title ||
        discoveredFromFresh ||
        undefined;
      if (canonicalTitleQuery) {
        canonicalTitleQuery =
          sanitizeStoreSearchQuery(canonicalTitleQuery) || undefined;
      }
      const storeSearchQuery =
        sanitizeStoreSearchQuery(
          canonicalTitleQuery || localMeta.isbn || effectiveLocalAuthor.title,
        ) || effectiveLocalAuthor.title;

      // Skip re-querying stores that already have a fresh non-merch cached offer
      const storesToQuery = this.apiCalls.filter(
        (call) =>
          !freshCarryoverBooks.some(
            (book) =>
              !book.isCachedPrice &&
              !isMerchTitle(book.title) &&
              this.matchesStoreName(book.store, call.name),
          ),
      );

      const storeSummary =
        storesToQuery.length > 0
          ? await callMultipleAPIsWithMeta(
              storeSearchQuery,
              storesToQuery,
              perStoreTimeoutMs,
              this.circuitBreaker,
              getRemainingFanoutBudgetMs(),
            )
          : {
              resultsByStore: [] as IBookInfo[][],
              outcomes: [],
              failedStores: [] as string[],
              timedOutStores: [] as string[],
              slowestStore: null,
              slowestStoreMs: 0,
              fanoutMs: 0,
              healthyStoreCount: 0,
              allStoresFailed: false,
            };
      this.recordFanoutSummary(metrics, storeSummary);

      const liveBuckets: IBookInfo[][] = [...storeSummary.resultsByStore];

      // If we queried with raw Cyrillic (e.g. "інтермецо") and discovered a canonical Latin title
      // (e.g. "Intermezzo") from one store, automatically retry stores that returned 0 results!
      if (!canonicalTitleQuery) {
        const discoveredLiveCanonical = this.discoverCanonicalQueryFromResults(
          effectiveLocalAuthor.title,
          liveBuckets,
        );
        if (discoveredLiveCanonical) {
          const cleanRetryQuery =
            sanitizeStoreSearchQuery(discoveredLiveCanonical) ||
            discoveredLiveCanonical;
          canonicalTitleQuery = cleanRetryQuery;
          const zeroResultStoreNames = new Set(
            storeSummary.outcomes
              .filter((o) => o.ok && o.books.length === 0)
              .map((o) => o.name),
          );
          const retryStores = storesToQuery.filter((call) =>
            zeroResultStoreNames.has(call.name),
          );
          const retryBudget = getRemainingFanoutBudgetMs();
          if (retryStores.length > 0 && retryBudget >= 300) {
            const retrySummary = await callMultipleAPIsWithMeta(
              cleanRetryQuery,
              retryStores,
              perStoreTimeoutMs,
              this.circuitBreaker,
              retryBudget,
            );
            this.recordFanoutSummary(metrics, retrySummary);
            liveBuckets.push(...retrySummary.resultsByStore);
          }
        }
      }

      const staleForFailed = await this.measureDb(metrics, () =>
        this.catalogCache.findFallbackForStores(
          effectiveLocalAuthor.title,
          storeSummary.failedStores,
          localMeta.isbn,
        ),
      );
      const mergedWithLocal = this.mergeWithCachedFallback(
        this.mergeWithCachedFallback(
          this.mergeWithCachedFallback(
            this.mergeWithCachedFallback(liveBuckets, freshCarryoverBooks),
            staleForFailed,
          ),
          localMeta.books,
        ),
        staleCatalogCarryover,
      );

      const matchedBooks = this.matchBooksWithPhoneticFallback(
        effectiveLocalAuthor.title,
        mergedWithLocal,
        effectiveLocalAuthor.author,
        canonicalTitleQuery || localMeta.title,
        formattedQuery,
      );

      if (matchedBooks.length > 0) {
        const result = await this.measureDb(metrics, () =>
          this.resolveAndGroupBooksWithAliases(matchedBooks),
        );
        this.scheduleBackgroundPersistence(
          matchedBooks,
          result,
          cacheKey,
          canonicalTitleQuery || localMeta.title || formattedQuery,
          localMeta.isbn,
        );
        this.fireAndForgetSearchLog(
          result,
          telegramId,
          formattedQuery,
          matchedBooks,
          undefined,
          false,
          skipAnalytics,
        );
        this.logSearchLatency(metrics);
        return {
          results: result,
          normalizedQuery: formattedQuery,
          fromResponseCache: false,
          cacheKey,
        };
      }
    }

    // 7. Branch B: Standard / Canonical-Corrected / Local-ISBN-assisted bookstore search
    let resolvedCanonicalQuery =
      localMeta.correctedQuery ||
      discoveredFromFresh ||
      (localMeta.title &&
      phoneticSimilarity(formattedQuery, localMeta.title) >= 0.85
        ? sanitizeStoreSearchQuery(localMeta.title)
        : undefined);
    if (resolvedCanonicalQuery) {
      resolvedCanonicalQuery =
        sanitizeStoreSearchQuery(resolvedCanonicalQuery) || undefined;
    }
    const primaryQuery =
      sanitizeStoreSearchQuery(resolvedCanonicalQuery || formattedQuery) ||
      formattedQuery;

    const primaryBudget = getRemainingFanoutBudgetMs();
    const primarySearches: Array<ReturnType<typeof callMultipleAPIsWithMeta>> =
      [
        callMultipleAPIsWithMeta(
          primaryQuery,
          this.apiCalls,
          perStoreTimeoutMs,
          this.circuitBreaker,
          primaryBudget,
        ),
      ];

    // Only fan out by a single book's ISBN when the query targets a specific book (not a broad series like "Гаррі Поттер")
    const isSpecificBookMatch =
      Boolean(localMeta.isbn) &&
      Boolean(localMeta.title) &&
      phoneticSimilarity(primaryQuery, localMeta.title ?? '') >= 0.85;

    if (isSpecificBookMatch && localMeta.isbn) {
      primarySearches.push(
        callMultipleAPIsWithMeta(
          localMeta.isbn,
          this.apiCalls,
          perStoreTimeoutMs,
          this.circuitBreaker,
          primaryBudget,
        ),
      );
    }

    const searchSummaries = await Promise.all(primarySearches);
    for (const summary of searchSummaries) {
      this.recordFanoutSummary(metrics, summary);
    }
    const multiApiSummary = searchSummaries[0];
    const combinedLiveByStore: IBookInfo[][] = searchSummaries.flatMap(
      (s) => s.resultsByStore,
    );

    // If raw/misspelled query yielded a canonical spelling from partial store results (e.g., "гарі потер" -> "Гаррі Поттер"
    // or "інтермецо" -> "Intermezzo"), retry stores that returned 0 results or only merch!
    if (!resolvedCanonicalQuery) {
      const discoveredFromLive = this.discoverCanonicalQueryFromResults(
        formattedQuery,
        combinedLiveByStore,
      );
      if (discoveredFromLive) {
        const cleanRetryQuery =
          sanitizeStoreSearchQuery(discoveredFromLive) || discoveredFromLive;
        resolvedCanonicalQuery = cleanRetryQuery;
        const allowMerchQuery = queryExplicitlyRequestsMerch(formattedQuery);
        const retryStoreNames = new Set(
          multiApiSummary.outcomes
            .filter(
              (o) =>
                o.ok &&
                (o.books.length === 0 ||
                  (!allowMerchQuery &&
                    o.books.every((b) => isMerchTitle(b.title)))),
            )
            .map((o) => o.name),
        );
        const retryStores = this.apiCalls.filter((c) =>
          retryStoreNames.has(c.name),
        );
        const retryBudget = getRemainingFanoutBudgetMs();
        if (retryStores.length > 0 && retryBudget >= 300) {
          const retrySummary = await callMultipleAPIsWithMeta(
            cleanRetryQuery,
            retryStores,
            perStoreTimeoutMs,
            this.circuitBreaker,
            retryBudget,
          );
          this.recordFanoutSummary(metrics, retrySummary);
          combinedLiveByStore.push(...retrySummary.resultsByStore);
        }
      }
    }

    const staleForFailedStores = await this.measureDb(metrics, () =>
      this.catalogCache.findFallbackForStores(
        resolvedCanonicalQuery || formattedQuery,
        multiApiSummary.failedStores,
        isSpecificBookMatch ? localMeta.isbn : undefined,
      ),
    );
    const mergedResultsByStore = this.mergeWithCachedFallback(
      this.mergeWithCachedFallback(
        this.mergeWithCachedFallback(
          this.mergeWithCachedFallback(
            preFetchedTitleCollisionBooks.length > 0
              ? [...combinedLiveByStore, preFetchedTitleCollisionBooks]
              : combinedLiveByStore,
            freshCarryoverBooks,
          ),
          staleForFailedStores,
        ),
        localMeta.books,
      ),
      staleCatalogCarryover,
    );

    let fuzzyBooks = this.matchBooksWithPhoneticFallback(
      resolvedCanonicalQuery || formattedQuery,
      mergedResultsByStore,
      undefined,
      resolvedCanonicalQuery && resolvedCanonicalQuery !== formattedQuery
        ? formattedQuery
        : localMeta.title,
      formattedQuery,
    );

    if (authorCollisionCarryoverBooks.length > 0 && fuzzyBooks.length > 0) {
      fuzzyBooks = this.appendAuthorCollisionCarryover(
        fuzzyBooks,
        authorCollisionCarryoverBooks,
      );
    }

    // 8. Secondary Fallback: Yakaboo author lookup ONLY when local author catalog missed AND direct search returned 0 results
    const yakabooBudget = getRemainingFanoutBudgetMs();
    if (fuzzyBooks.length === 0 && !localAuthor && yakabooBudget >= 300) {
      const yakabooAuthorOutcome = await this.safeYakabooLookup(
        'author',
        () => this.yakabooApiService.searchByAuthor(formattedQuery),
        Math.min(perStoreTimeoutMs, yakabooBudget),
      );
      this.recordSingleStoreLatency(
        metrics,
        'Yakaboo',
        yakabooAuthorOutcome.latencyMs,
        yakabooAuthorOutcome.timedOut,
      );

      if (yakabooAuthorOutcome.books.length > 0) {
        const highAuthorSimilarityBooks = yakabooAuthorOutcome.books.filter(
          (book) =>
            stringSimilarity(formattedQuery, book?.author || '') >
              YAKABOO_AUTHOR_SIMILARITY_THRESHOLD ||
            this.matchesCanonicalAuthor(book?.author, formattedQuery),
        );

        const authorBooksBudget = getRemainingFanoutBudgetMs();
        if (highAuthorSimilarityBooks.length > 0 && authorBooksBudget >= 300) {
          const authorsBooks = await this.getAuthorsBooks(
            highAuthorSimilarityBooks,
            formattedQuery,
            authorBooksBudget,
          );

          if (authorsBooks && authorsBooks.length > 0) {
            const rankedAuthorsBooks = applyMerchRankingPenalty(
              authorsBooks,
              formattedQuery,
            );
            const result = await this.measureDb(metrics, () =>
              this.resolveAndGroupBooksWithAliases(rankedAuthorsBooks),
            );
            this.scheduleBackgroundPersistence(
              rankedAuthorsBooks,
              result,
              cacheKey,
              formattedQuery,
            );
            this.fireAndForgetSearchLog(
              result,
              telegramId,
              formattedQuery,
              rankedAuthorsBooks,
              undefined,
              false,
              skipAnalytics,
            );
            this.logSearchLatency(metrics);
            return {
              results: result,
              normalizedQuery: formattedQuery,
              fromResponseCache: false,
              cacheKey,
            };
          }
        }
      }
    }

    // 9. Stale catalog fallback when live search returned 0 matches
    if (fuzzyBooks.length === 0) {
      const staleAny = await this.measureDb(metrics, () =>
        this.catalogCache.findAnyCachedBooks(
          resolvedCanonicalQuery || formattedQuery,
          localMeta.isbn,
        ),
      );
      if (staleAny.length > 0) {
        const matchedStale = this.matchBooksWithPhoneticFallback(
          resolvedCanonicalQuery || formattedQuery,
          [staleAny],
          undefined,
          localMeta.title,
          formattedQuery,
        );
        fuzzyBooks =
          matchedStale.length > 0
            ? matchedStale
            : applyMerchRankingPenalty(uniqifyBooks(staleAny), formattedQuery);
      }
    }

    const result = await this.measureDb(metrics, () =>
      this.resolveAndGroupBooksWithAliases(fuzzyBooks),
    );

    // 10. Keyboard Layout Auto-Fix Fallback (EN QWERTY -> UA ЙЦУКЕН) on 0 results
    if (result.length === 0 && !isLayoutRetry && normalized.layoutFallback) {
      this.logger.log(
        `[LAYOUT FALLBACK] 0 results for "${rawQuery}". Retrying once with Ukrainian layout "${normalized.layoutFallback}"`,
      );
      return this.executeSearchWithMeta(
        telegramId,
        normalized.layoutFallback,
        true,
        options,
      );
    }

    this.scheduleBackgroundPersistence(
      fuzzyBooks,
      result,
      cacheKey,
      formattedQuery,
      localMeta.isbn,
    );

    this.fireAndForgetSearchLog(
      result,
      telegramId,
      formattedQuery,
      fuzzyBooks,
      {
        allFailed: multiApiSummary.allStoresFailed,
        errorMessage: multiApiSummary.allStoresFailed
          ? multiApiSummary.outcomes
              .map((o) => `${o.name}: ${o.errorMessage ?? 'failed'}`)
              .slice(0, 3)
              .join('; ')
          : undefined,
      },
      false,
      skipAnalytics,
    );

    this.logSearchLatency(metrics);
    return {
      results: result,
      normalizedQuery: formattedQuery,
      fromResponseCache: false,
      cacheKey,
    };
  }

  private async probeStoreForDebug(
    apiCall: ApiCall,
    query: string,
  ): Promise<{ trace: SearchDebugStoreTrace; books: IBookInfo[] }> {
    if (!this.circuitBreaker.canRequest(apiCall.name)) {
      return {
        trace: {
          store_name: apiCall.name,
          source: 'skipped',
          latency_ms: 0,
          results_count: 0,
          error: 'Circuit breaker open',
        },
        books: [],
      };
    }

    const started = Date.now();
    const timeoutMs = getStoreScraperTimeoutMs();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    try {
      const raw = await Promise.race([
        runWithHttpAbortSignal(controller.signal, () =>
          apiCall.service.search.length >= 2
            ? apiCall.service.search(query, controller.signal)
            : apiCall.service.search(query),
        ),
        timeoutPromise,
      ]);
      const books = Array.isArray(raw) ? raw : [];
      return {
        trace: {
          store_name: apiCall.name,
          source: 'live',
          latency_ms: Date.now() - started,
          results_count: books.length,
          error: null,
        },
        books,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        trace: {
          store_name: apiCall.name,
          source: 'live',
          latency_ms: Date.now() - started,
          results_count: 0,
          error: msg.slice(0, 240),
        },
        books: [],
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Dry-run search pipeline debugger for /api/admin/search/debug.
   * Executes query normalization, synonym rewrite, local author & DB lookups,
   * and (on cache miss) store lookups WITHOUT logging anything to user analytics.
   */
  async debugSearchPipeline(
    rawQueryInput: unknown,
    options?: { bypassCache?: boolean },
  ): Promise<SearchPipelineDebugResponse> {
    if (typeof rawQueryInput !== 'string') {
      throw new BadRequestException('Field "query" must be a non-empty string');
    }
    const rawQuery = rawQueryInput.trim();
    if (rawQuery.length === 0 || rawQuery.length > 256) {
      throw new BadRequestException(
        'Field "query" must be between 1 and 256 characters',
      );
    }

    const totalStart = Date.now();
    const bypassCache = Boolean(options?.bypassCache);
    const normalized = QueryNormalizer.normalize(rawQuery);
    const detectedIsbn = normalized.isbn;
    let effectiveQuery = normalized.cleaned;
    let synonymApplied: string | null = null;

    if (!detectedIsbn && effectiveQuery && this.synonymsService) {
      const synonymRes =
        await this.synonymsService.resolveSynonym(effectiveQuery);
      if (synonymRes.appliedSynonym) {
        effectiveQuery = synonymRes.rewrittenQuery;
        synonymApplied = `${synonymRes.appliedSynonym.source_term} -> ${synonymRes.appliedSynonym.target_term}`;
      }
    }

    const phoneticKey = toPhoneticKey(effectiveQuery);
    const apiCalls = this.apiCalls;

    if (!effectiveQuery) {
      return {
        raw_query: rawQuery,
        normalized_query: '',
        synonym_applied: synonymApplied,
        phonetic_key: '',
        detected_isbn: null,
        local_author_match: null,
        local_db_hit: false,
        yakaboo_called: false,
        total_latency_ms: Date.now() - totalStart,
        stores: apiCalls.map((call) => ({
          store_name: call.name,
          source: 'skipped',
          latency_ms: 0,
          results_count: 0,
          error: null,
        })),
      };
    }

    const cacheKey = this.buildSearchCacheKey(detectedIsbn, effectiveQuery);

    const localAuthor =
      !detectedIsbn && this.authorCatalog
        ? await this.authorCatalog.resolveAuthorFromQuery(effectiveQuery)
        : null;
    const localAuthorMatch = localAuthor?.author ?? null;
    const effectiveTitleQuery = localAuthor?.title || effectiveQuery;

    // Helper to build per-store cache traces from a set of cached books
    const buildCacheStoreTraces = (
      cachedBooks: IBookInfo[],
      lookupLatencyMs: number,
    ): SearchDebugStoreTrace[] => {
      const countsByStore = new Map<string, number>();
      for (const book of cachedBooks) {
        const key = (book.store || '').toLowerCase();
        countsByStore.set(key, (countsByStore.get(key) ?? 0) + 1);
      }
      return apiCalls.map((call) => {
        const lower = call.name.toLowerCase();
        let count = countsByStore.get(lower) ?? 0;
        if (count === 0) {
          for (const [storeKey, cnt] of countsByStore.entries()) {
            if (storeKey.includes(lower) || lower.includes(storeKey)) {
              count += cnt;
            }
          }
        }
        return {
          store_name: call.name,
          source: count > 0 ? 'cache' : 'skipped',
          latency_ms: count > 0 ? lookupLatencyMs : 0,
          results_count: count,
          error: null,
        };
      });
    };

    // 1. Check Redis grouped cache
    const cacheLookupStart = Date.now();
    let redisCached: string | null = null;
    if (!bypassCache) {
      try {
        redisCached = await this.redisService.get(cacheKey);
      } catch {
        redisCached = null;
      }
    }

    if (redisCached) {
      try {
        const parsed = JSON.parse(redisCached) as IBookGroupResult[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          const cachedBooks: IBookInfo[] = [];
          for (const group of parsed) {
            for (const groupData of Object.values(group)) {
              for (const formatType of [1, 2, 3] as const) {
                cachedBooks.push(...(groupData.books[formatType] || []));
              }
            }
          }
          return {
            raw_query: rawQuery,
            normalized_query: effectiveQuery,
            synonym_applied: synonymApplied,
            phonetic_key: phoneticKey,
            detected_isbn: detectedIsbn,
            local_author_match: localAuthorMatch,
            local_db_hit: true,
            yakaboo_called: false,
            total_latency_ms: Date.now() - totalStart,
            stores: buildCacheStoreTraces(
              cachedBooks,
              Date.now() - cacheLookupStart,
            ),
          };
        }
      } catch {
        // Ignore malformed cache payload and continue tracing
      }
    }

    // 2. Direct ISBN fast-path dry-run
    if (detectedIsbn) {
      const isbnLookupStart = Date.now();
      const localIsbn = await this.catalogCache.findBooksByIsbn(detectedIsbn);
      if (localIsbn.fresh.length > 0) {
        return {
          raw_query: rawQuery,
          normalized_query: effectiveQuery,
          synonym_applied: synonymApplied,
          phonetic_key: phoneticKey,
          detected_isbn: detectedIsbn,
          local_author_match: null,
          local_db_hit: true,
          yakaboo_called: false,
          total_latency_ms: Date.now() - totalStart,
          stores: buildCacheStoreTraces(
            localIsbn.fresh,
            Date.now() - isbnLookupStart,
          ),
        };
      }

      const localHit = localIsbn.all.length > 0;
      let yakabooCalled = false;
      let queryForStores = localIsbn.resolvedTitle || detectedIsbn;

      if (!localHit) {
        yakabooCalled = true;
        const yakabooRes = await this.safeYakabooLookup('ISBN-debug', () =>
          this.yakabooApiService.searchByIsbn(detectedIsbn),
        );
        if (yakabooRes.books[0]?.title) {
          queryForStores = yakabooRes.books[0].title;
        }
      }

      const liveProbes = await Promise.all(
        apiCalls.map((call) => this.probeStoreForDebug(call, queryForStores)),
      );
      if (
        liveProbes.some(
          (p) => p.trace.store_name === 'Yakaboo' && p.trace.source === 'live',
        )
      ) {
        yakabooCalled = true;
      }

      return {
        raw_query: rawQuery,
        normalized_query: effectiveQuery,
        synonym_applied: synonymApplied,
        phonetic_key: phoneticKey,
        detected_isbn: detectedIsbn,
        local_author_match: null,
        local_db_hit: localHit,
        yakaboo_called: yakabooCalled,
        total_latency_ms: Date.now() - totalStart,
        stores: liveProbes.map((p) => p.trace),
      };
    }

    // 3. Title / Author fresh catalog cache check (mirrors production coverage guard)
    const catalogStart = Date.now();
    const debugCoverage =
      typeof this.catalogCache.findCatalogCoverage === 'function'
        ? await this.catalogCache.findCatalogCoverage(effectiveTitleQuery)
        : null;
    const freshCatalogBooks = debugCoverage
      ? debugCoverage.fresh
      : await this.catalogCache.findFreshBooks(effectiveTitleQuery);
    if (freshCatalogBooks.length > 0) {
      const matchedCatalog = this.matchBooksWithPhoneticFallback(
        effectiveTitleQuery,
        [freshCatalogBooks],
        localAuthorMatch ?? undefined,
      );
      if (matchedCatalog.length > 0) {
        const freshStores = new Set(
          matchedCatalog
            .filter((b) => !isMerchTitle(b.title))
            .map((b) => (b.store || '').trim().toLowerCase())
            .filter(Boolean),
        );
        const hasFullCoverage =
          !debugCoverage ||
          debugCoverage.hasFreshQuerySnapshot ||
          freshStores.size >= 3;

        if (hasFullCoverage) {
          return {
            raw_query: rawQuery,
            normalized_query: effectiveQuery,
            synonym_applied: synonymApplied,
            phonetic_key: phoneticKey,
            detected_isbn: null,
            local_author_match: localAuthorMatch,
            local_db_hit: true,
            yakaboo_called: false,
            total_latency_ms: Date.now() - totalStart,
            stores: buildCacheStoreTraces(
              matchedCatalog,
              Date.now() - catalogStart,
            ),
          };
        }
      }
    }

    // 4. Local DB metadata check + live store dry-run
    const localMeta = await this.catalogCache.findLocalMatchMetadata(
      effectiveTitleQuery,
      localAuthorMatch ?? undefined,
    );
    const localDbHit = localMeta.books.length > 0;
    const rawLiveSearchTerm = localAuthor
      ? localMeta.correctedQuery ||
        localMeta.title ||
        localMeta.isbn ||
        effectiveTitleQuery
      : localMeta.correctedQuery || localMeta.title || effectiveQuery;
    const liveSearchTerm =
      sanitizeStoreSearchQuery(rawLiveSearchTerm) || effectiveQuery;

    const liveProbes = await Promise.all(
      apiCalls.map((call) => this.probeStoreForDebug(call, liveSearchTerm)),
    );

    const yakabooCalled = liveProbes.some(
      (p) => p.trace.store_name === 'Yakaboo' && p.trace.source === 'live',
    );

    return {
      raw_query: rawQuery,
      normalized_query: effectiveQuery,
      synonym_applied: synonymApplied,
      phonetic_key: phoneticKey,
      detected_isbn: localMeta.isbn ?? null,
      local_author_match: localAuthorMatch,
      local_db_hit: localDbHit,
      yakaboo_called: yakabooCalled,
      total_latency_ms: Date.now() - totalStart,
      stores: liveProbes.map((p) => p.trace),
    };
  }

  /**
   * Executes the exact production user search pipeline (normalization, synonyms,
   * local ISBN/author resolution, phonetic matching, cache/live bookstore aggregation,
   * and final ranking) with skipAnalytics: true so ZERO search logs or user stats
   * are written to the database.
   */
  async searchAsUser(
    rawQueryInput: unknown,
    options?: { bypassCache?: boolean },
  ): Promise<SearchAsUserResponse> {
    if (typeof rawQueryInput !== 'string') {
      throw new BadRequestException('Field "query" must be a non-empty string');
    }
    const query = rawQueryInput.trim();
    if (query.length === 0 || query.length > 256) {
      throw new BadRequestException(
        'Field "query" must be between 1 and 256 characters',
      );
    }

    const startedAt = Date.now();
    const {
      results: groupedResults,
      normalizedQuery,
      fromResponseCache,
      hasBookIds,
      cacheKey,
    } = await this.executeSearchWithMeta(BigInt(0), query, false, {
      skipAnalytics: true,
      bypassCache: Boolean(options?.bypassCache),
    });

    const skipIdDbLookup = Boolean(fromResponseCache && hasBookIds);
    const resolvedGroupedResults = skipIdDbLookup
      ? groupedResults
      : await this.attachBookIds(groupedResults, {
          ensureMissing: !fromResponseCache,
        });

    if (!skipIdDbLookup && cacheKey && resolvedGroupedResults.length > 0) {
      if (this.hasValidBookIds(resolvedGroupedResults)) {
        void this.cacheSearchResponseIfValidIds(
          cacheKey,
          resolvedGroupedResults,
        );
      } else {
        this.logger.warn(
          `Skipping Redis cache write for "${cacheKey}" — one or more book cards are missing canonical Book.id`,
        );
      }
    }

    const results: SearchAsUserResultItem[] = [];
    for (const group of resolvedGroupedResults) {
      for (const [displayTitle, groupData] of Object.entries(group)) {
        const flatBooks: IBookInfo[] = [];
        for (const formatType of [1, 2, 3] as const) {
          const formatBooks = groupData.books[formatType] || [];
          for (const book of formatBooks) {
            flatBooks.push({
              ...book,
              format: book.format || formatType,
            });
          }
        }

        if (flatBooks.length === 0) {
          continue;
        }

        const publisherEnrichedFlat = enrichPublishers(flatBooks);
        const flatBooksWithIds: IBookInfo[] = deduplicateOffersByCanonicalUrl(
          publisherEnrichedFlat.map((book) =>
            normalizeOfferForResponse({
              ...book,
              id: book.id ?? null,
            }),
          ),
        );

        const primaryOffer = selectPrimaryOffer(flatBooksWithIds, displayTitle);
        const primaryOfferWithId = selectPrimaryOffer(
          flatBooksWithIds.filter((b) => Boolean(b.id)),
          displayTitle,
        );
        const primaryOfferWithIsbn = selectPrimaryOffer(
          flatBooksWithIds.filter((b) => Boolean(normalizeIsbn(b.isbn))),
          displayTitle,
        );

        let author: string | null =
          primaryOffer?.author && primaryOffer.author.trim()
            ? primaryOffer.author.trim()
            : null;
        let isbn: string | null =
          (primaryOffer?.isbn && primaryOffer.isbn.trim()) ||
          (primaryOfferWithIsbn?.isbn && primaryOfferWithIsbn.isbn.trim()) ||
          null;
        let publisher: string | null =
          normalizePublisherName(primaryOffer?.publisher) ??
          normalizePublisherName(primaryOfferWithIsbn?.publisher) ??
          null;
        let bookId: string | null =
          primaryOffer?.id || primaryOfferWithId?.id || null;

        const dedupedOffers = new Map<string, SearchAsUserOffer>();

        for (const book of flatBooksWithIds) {
          if (!author && book.author && book.author.trim()) {
            author = book.author.trim();
          }
          if (!isbn && book.isbn && book.isbn.trim()) {
            isbn = book.isbn.trim();
          }
          if (!publisher && book.publisher) {
            publisher = normalizePublisherName(book.publisher);
          }
          if (!bookId && book.id) {
            bookId = book.id;
          }

          if (!book.link) continue;
          const canonUrl = canonicalizeOfferLink(book.link);
          const offerKey = canonUrl || `${book.store}:${book.link}`;
          const candidateFormat = canonicalFormatToCode(
            classifyOfferFormat(book),
          );
          const candidate: SearchAsUserOffer = {
            store_name: book.store || 'Unknown',
            price: normalizeOfferPrice(book.price),
            currency: 'UAH',
            in_stock: resolveOfferInStock(book),
            url: book.link,
            publisher: normalizePublisherName(book.publisher),
            format: candidateFormat,
          };
          const existing = dedupedOffers.get(offerKey);
          if (!existing) {
            dedupedOffers.set(offerKey, candidate);
          } else {
            const resolvedFormatCode = canonicalFormatToCode(
              resolveFormatConflict(
                formatCodeToCanonicalFormat(existing.format),
                formatCodeToCanonicalFormat(candidate.format),
              ),
            );
            const candidateBetter =
              (!existing.in_stock && candidate.in_stock) ||
              (existing.in_stock === candidate.in_stock &&
                candidate.price !== null &&
                (existing.price === null || candidate.price < existing.price));
            if (candidateBetter) {
              dedupedOffers.set(offerKey, {
                ...candidate,
                format: resolvedFormatCode,
                publisher: candidate.publisher ?? existing.publisher,
              });
            } else {
              dedupedOffers.set(offerKey, {
                ...existing,
                format: resolvedFormatCode,
                publisher: existing.publisher ?? candidate.publisher,
              });
            }
          }
        }

        const offers = Array.from(dedupedOffers.values()).sort(
          compareOffersPaperFirst,
        );
        const minPrice = computePaperFirstMinPrice(offers);

        results.push({
          id: bookId,
          title: displayTitle || flatBooks[0].title,
          author,
          isbn,
          publisher,
          min_price: minPrice,
          offers,
        });
      }
    }

    return {
      query,
      normalized_query: normalizedQuery,
      total_results: results.length,
      latency_ms: Date.now() - startedAt,
      results,
    };
  }
}

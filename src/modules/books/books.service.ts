import {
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
import { CACHE_TTL } from './constants/cacheTTL';
import { API_TIMEOUT } from './constants/api-timeout';
import { type IBookInfo } from '../common/interfaces/api/book.info';
import { RedisService } from '../redis/redis.service';
import { BooksRepository } from './books.repository';
import { SearchLogService } from '../analytics/services/user/search-log.service';
import { resolveAndGroupBooks } from './lib/merge/resolveAndGroupBooks';
import { fuzzyMatching } from './lib/fuzzy-filtering/fuzzyMatching';
import { getTitleWithoutAuthor } from './lib/getTitleWithoutAuthor';
import { type ApiCall } from './interfaces/services.type';
import {
  callMultipleAPIs,
  callMultipleAPIsWithMeta,
} from './lib/callMultipleAPIs';
import { uniqifyBooks } from './lib/unuiqifyBooks';
import { CacheLogService } from '../analytics/services/user/cache-log.service';
import { type IBookGroupResult } from './interfaces/book.group';
import stringSimilarity from 'string-similarity-js';
import { YAKABOO_AUTHOR_SIMILARITY_THRESHOLD } from './constants/fuzzy-thresholds';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { CatalogCacheService } from './catalog/catalog-cache.service';
import { AuthorCatalogService } from './catalog/author-catalog.service';
import { QueryNormalizer } from './utils/query-normalizer';
import { matchBooksPhonetically } from './utils/phonetic-matching.util';

@Injectable()
export class BooksService {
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
    timeoutMs: number = API_TIMEOUT,
  ): Promise<{ books: IBookInfo[]; failed: boolean }> {
    if (!this.circuitBreaker.canRequest('Yakaboo')) {
      this.logger.warn(
        `Skipping Yakaboo ${label} lookup — circuit breaker is OPEN`,
      );
      return { books: [], failed: true };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(new Error(`Yakaboo ${label} timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    });

    try {
      const result = await Promise.race([fn(), timeoutPromise]);
      const books = Array.isArray(result) ? result : [];
      this.circuitBreaker.recordSuccess('Yakaboo');
      return { books, failed: false };
    } catch (error) {
      this.circuitBreaker.recordFailure('Yakaboo', error);
      this.logger.warn(
        `Yakaboo ${label} lookup failed (non-fatal, degrading gracefully): ${error instanceof Error ? error.message : String(error)}`,
      );
      return { books: [], failed: true };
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

  /**
   * Runs existing fuzzyMatching first (preserving all core relevance scoring),
   * and only falls back to additive phonetic matching when same-script matching yields 0 results.
   */
  private matchBooksWithPhoneticFallback(
    queryTitle: string,
    booksByStore: IBookInfo[][],
    author?: string,
    alternateTitle?: string,
  ): IBookInfo[] {
    let matched = fuzzyMatching(
      queryTitle,
      booksByStore as unknown as IBookInfo[],
      author,
    );

    if (
      matched.length === 0 &&
      alternateTitle &&
      alternateTitle !== queryTitle
    ) {
      matched = fuzzyMatching(
        alternateTitle,
        booksByStore as unknown as IBookInfo[],
        author,
      );
    }

    if (matched.length === 0) {
      matched = matchBooksPhonetically(queryTitle, booksByStore, author);
    }

    if (
      matched.length === 0 &&
      alternateTitle &&
      alternateTitle !== queryTitle
    ) {
      matched = matchBooksPhonetically(alternateTitle, booksByStore, author);
    }

    return matched;
  }

  private async saveBooks(
    books: IBookInfo[],
    queryId: number,
    cacheKey: string,
    query?: string,
    isbn?: string,
  ) {
    const liveBooks = books.filter((b) => !b.isCachedPrice);
    if (liveBooks.length > 0) {
      await this.booksRepository.saveBooks(liveBooks, queryId);
      await this.catalogCache.indexBooks(liveBooks, query, isbn);
    }

    const cacheValue = resolveAndGroupBooks(books);
    if (cacheValue.length > 0) {
      try {
        await this.redisService.set(
          cacheKey,
          JSON.stringify(cacheValue),
          CACHE_TTL,
        );
      } catch (error) {
        this.logger.warn(
          `Failed to cache search result in Redis: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async getAuthorsBooks(authorBooks: IBookInfo[], query: string) {
    const authorsArray = authorBooks
      .map((book) => book.author)
      .filter((author): author is string => typeof author === 'string');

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
            API_TIMEOUT,
            this.circuitBreaker,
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
        API_TIMEOUT,
        this.circuitBreaker,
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

  private async handleRawBooksCache(
    cachedResult: IBookGroupResult[],
    queryId: number,
    cacheKey: string,
    query: string,
  ): Promise<string[]> {
    const rawBooksFromCache: IBookInfo[] = [];
    for (const group of cachedResult) {
      for (const groupData of Object.values(group)) {
        for (const formatType of [1, 2, 3] as const) {
          const books = groupData.books[formatType] || [];
          rawBooksFromCache.push(...books);
        }
      }
    }

    if (rawBooksFromCache.length > 0) {
      await this.saveBooks(rawBooksFromCache, queryId, cacheKey, query);
    }

    return this.extractBookLinks(cachedResult);
  }

  private async handleSearchLog(
    result: IBookGroupResult[],
    telegramId: bigint,
    formattedQuery: string,
    rawBooks: IBookInfo[] | Array<{ link: string; similarity: number }>,
    upstreamFailure?: { allFailed: boolean; errorMessage?: string },
  ) {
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
        { resultCount: result.length },
      );
    }
  }

  private getUniqueBookLinks(books: IBookInfo[]): string[] {
    const rawBookLinks = books
      .map((book) => book.link)
      .filter((link): link is string => !!link);
    return [...new Set(rawBookLinks)];
  }

  async searchBook(
    telegramId: bigint,
    query: string,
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

    return this.executeSearch(telegramId, query, false);
  }

  private async executeSearch(
    telegramId: bigint,
    rawQuery: string,
    isLayoutRetry: boolean,
  ): Promise<IBookGroupResult[]> {
    const normalized = QueryNormalizer.normalize(rawQuery);
    const formattedQuery = normalized.cleaned;
    const detectedIsbn = normalized.isbn;
    const probablyIsbn = Boolean(detectedIsbn);

    if (!formattedQuery) {
      return [];
    }

    const cacheKey = detectedIsbn
      ? `search:${detectedIsbn}`
      : `search:${formattedQuery}`;
    const startTime = Date.now();
    const queryId =
      await this.booksRepository.getOrCreateQueryId(formattedQuery);
    this.logger.log(`[SEARCH START] Key: ${cacheKey}`);

    // 1. Redis grouped-response cache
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
      this.logger.log('Redis cache hit');
      const cachedResult = JSON.parse(cached) as IBookGroupResult[];
      if (cachedResult.length > 0) {
        const bookLinks = await this.handleRawBooksCache(
          cachedResult,
          queryId,
          cacheKey,
          formattedQuery,
        );
        const booksFromCache = bookLinks.map((link) => ({
          link,
          similarity: 0.0,
        }));
        try {
          await this.handleSearchLog(
            cachedResult,
            telegramId,
            formattedQuery,
            booksFromCache,
          );
        } catch (error) {
          this.logger.error(
            `Failed to log search: ${error instanceof Error ? error.message : String(error)}.`,
            error,
          );
        }
        return cachedResult;
      }
    }

    // 2. Direct ISBN Fast-Path (Local DB & ISBN cache FIRST, skipping Yakaboo on local hit)
    if (probablyIsbn && detectedIsbn) {
      const localIsbn = await this.catalogCache.findBooksByIsbn(detectedIsbn);

      if (localIsbn.fresh.length > 0) {
        const uniqueLocalFresh = uniqifyBooks(localIsbn.fresh);
        const groupedLocal = resolveAndGroupBooks(uniqueLocalFresh);
        if (groupedLocal.length > 0) {
          this.logger.log(
            `[LOCAL ISBN HIT] Serving ${uniqueLocalFresh.length} local DB/cache matches for ISBN ${detectedIsbn} (skipping Yakaboo)`,
          );
          try {
            await this.redisService.set(
              cacheKey,
              JSON.stringify(groupedLocal),
              CACHE_TTL,
            );
            await this.handleSearchLog(
              groupedLocal,
              telegramId,
              formattedQuery,
              uniqueLocalFresh,
            );
          } catch (error) {
            this.logger.error(
              `Failed to log local ISBN hit: ${error instanceof Error ? error.message : String(error)}.`,
              error,
            );
          }
          return groupedLocal;
        }
      }

      // If local DB already knows this ISBN (even if prices are stale), use local title
      // to refresh bookstore prices directly WITHOUT calling Yakaboo ISBN resolver.
      let resolvedTitle = localIsbn.resolvedTitle;
      let combinedResultsByStore: IBookInfo[][] = [];
      let failedStores: string[] = [];
      let allStoresFailed = false;

      if (localIsbn.all.length > 0) {
        this.logger.log(
          `[LOCAL ISBN METADATA HIT] Refreshing prices for ISBN ${detectedIsbn} via local metadata (skipping Yakaboo ISBN lookup)`,
        );
        const refreshQuery = resolvedTitle || detectedIsbn;
        const refreshSummary = await callMultipleAPIsWithMeta(
          refreshQuery,
          this.apiCalls,
          API_TIMEOUT,
          this.circuitBreaker,
        );
        combinedResultsByStore = this.mergeWithCachedFallback(
          refreshSummary.resultsByStore,
          localIsbn.all,
        );
        failedStores = refreshSummary.failedStores;
        allStoresFailed = refreshSummary.allStoresFailed;
      } else {
        // No local DB record for this ISBN yet -> fall back to Yakaboo + direct store ISBN search
        const [yakabooIsbnOutcome, directIsbnSummary] = await Promise.all([
          this.safeYakabooLookup('ISBN', () =>
            this.yakabooApiService.searchByIsbn(detectedIsbn),
          ),
          callMultipleAPIsWithMeta(
            detectedIsbn,
            this.apiCalls.filter((c) => c.name !== 'Yakaboo'),
            API_TIMEOUT,
            this.circuitBreaker,
          ),
        ]);

        resolvedTitle =
          yakabooIsbnOutcome.books[0]?.title ||
          directIsbnSummary.resultsByStore.flat()[0]?.title;

        combinedResultsByStore = [
          yakabooIsbnOutcome.books,
          ...directIsbnSummary.resultsByStore,
        ];
        failedStores = [
          ...(yakabooIsbnOutcome.failed ? ['Yakaboo'] : []),
          ...directIsbnSummary.failedStores,
        ];
        allStoresFailed =
          yakabooIsbnOutcome.failed && directIsbnSummary.allStoresFailed;

        if (resolvedTitle) {
          const titleSearchSummary = await callMultipleAPIsWithMeta(
            resolvedTitle,
            this.apiCalls,
            API_TIMEOUT,
            this.circuitBreaker,
          );
          combinedResultsByStore = titleSearchSummary.resultsByStore;
          failedStores = titleSearchSummary.failedStores;
          allStoresFailed = titleSearchSummary.allStoresFailed;
        }
      }

      const staleForFailed = await this.catalogCache.findFallbackForStores(
        resolvedTitle || formattedQuery,
        failedStores,
        detectedIsbn,
      );
      const mergedByStore = this.mergeWithCachedFallback(
        combinedResultsByStore,
        staleForFailed,
      );

      let fuzzyBooks = resolvedTitle
        ? this.matchBooksWithPhoneticFallback(resolvedTitle, mergedByStore)
        : uniqifyBooks(mergedByStore.flat());

      if (fuzzyBooks.length === 0) {
        const anyCached = await this.catalogCache.findAnyCachedBooks(
          formattedQuery,
          detectedIsbn,
        );
        if (anyCached.length > 0) {
          fuzzyBooks = uniqifyBooks(anyCached);
        }
      }

      const endTime = Date.now();
      this.logger.log(`Time taken (ISBN): ${endTime - startTime}ms`);

      await this.saveBooks(
        fuzzyBooks,
        queryId,
        cacheKey,
        resolvedTitle || formattedQuery,
        detectedIsbn,
      );
      const result = resolveAndGroupBooks(fuzzyBooks);

      try {
        await this.handleSearchLog(
          result,
          telegramId,
          formattedQuery,
          fuzzyBooks,
          { allFailed: allStoresFailed },
        );
      } catch (error) {
        this.logger.error(
          `Failed to log search: ${error instanceof Error ? error.message : String(error)}.`,
          error,
        );
      }
      return result;
    }

    // 3. Local Author Resolution BEFORE external calls (Task 3)
    const localAuthor = this.authorCatalog
      ? await this.authorCatalog.resolveAuthorFromQuery(formattedQuery)
      : null;

    const effectiveTitleQuery = localAuthor?.title || formattedQuery;
    const effectiveAuthor = localAuthor?.author;

    // 4. Fresh Catalog Cache Hit (exact + phonetic + pg_trgm)
    const freshCatalogBooks =
      await this.catalogCache.findFreshBooks(effectiveTitleQuery);
    if (freshCatalogBooks.length > 0) {
      const matchedCatalog = this.matchBooksWithPhoneticFallback(
        effectiveTitleQuery,
        [freshCatalogBooks],
        effectiveAuthor,
      );

      const catalogGrouped = resolveAndGroupBooks(matchedCatalog);
      if (catalogGrouped.length > 0) {
        this.logger.log(
          `[CATALOG CACHE HIT] Serving ${matchedCatalog.length} fresh catalog matches for "${formattedQuery}"`,
        );
        try {
          await this.redisService.set(
            cacheKey,
            JSON.stringify(catalogGrouped),
            CACHE_TTL,
          );
          await this.handleSearchLog(
            catalogGrouped,
            telegramId,
            formattedQuery,
            matchedCatalog,
          );
        } catch (error) {
          this.logger.error(
            `Failed to log catalog cache hit: ${error instanceof Error ? error.message : String(error)}.`,
            error,
          );
        }
        return catalogGrouped;
      }
    }

    // 5. Local DB metadata resolution (resolves local ISBN or canonical cross-script title like "Intermezzo")
    const localMeta = await this.catalogCache.findLocalMatchMetadata(
      effectiveTitleQuery,
      effectiveAuthor,
    );

    this.logger.log(
      `[CACHE MISS] Key: ${cacheKey}. LocalAuthor=${effectiveAuthor ?? 'none'}, LocalIsbn=${localMeta.isbn ?? 'none'}. Running parallel query across ${this.apiCalls.length} bookstores.`,
    );

    // 6. Branch A: Local Author resolved (decoupled from Yakaboo!)
    if (localAuthor) {
      if (localAuthor.isAuthorOnly) {
        const [authorDbBooks, authorStoreSummary] = await Promise.all([
          this.catalogCache.findBooksByAuthor(localAuthor.author),
          callMultipleAPIsWithMeta(
            localAuthor.author,
            this.apiCalls,
            API_TIMEOUT,
            this.circuitBreaker,
          ),
        ]);

        const mergedAuthorByStore = this.mergeWithCachedFallback(
          authorStoreSummary.resultsByStore,
          authorDbBooks,
        );
        const authorBooks = uniqifyBooks(
          mergedAuthorByStore.flat().filter((book) => {
            if (!book.author) return false;
            return (
              stringSimilarity(
                localAuthor.author.toLowerCase(),
                book.author.toLowerCase(),
              ) > 0.45 ||
              matchBooksPhonetically(localAuthor.author, [
                { ...book, title: book.author },
              ]).length > 0
            );
          }),
        );

        if (authorBooks.length > 0) {
          await this.saveBooks(authorBooks, queryId, cacheKey, formattedQuery);
          const result = resolveAndGroupBooks(authorBooks);
          try {
            await this.handleSearchLog(
              result,
              telegramId,
              formattedQuery,
              authorBooks,
            );
          } catch (error) {
            this.logger.error(
              `Failed to log search: ${error instanceof Error ? error.message : String(error)}.`,
              error,
            );
          }
          return result;
        }
      } else {
        // Author + Title split locally (e.g., "коцюбинський інтермецо" -> author + "інтермецо")
        const storeSearchQuery =
          localMeta.title || localMeta.isbn || localAuthor.title;

        const storeSummary = await callMultipleAPIsWithMeta(
          storeSearchQuery,
          this.apiCalls,
          API_TIMEOUT,
          this.circuitBreaker,
        );

        const staleForFailed = await this.catalogCache.findFallbackForStores(
          localAuthor.title,
          storeSummary.failedStores,
          localMeta.isbn,
        );
        const mergedWithLocal = this.mergeWithCachedFallback(
          this.mergeWithCachedFallback(
            storeSummary.resultsByStore,
            staleForFailed,
          ),
          localMeta.books,
        );

        const matchedBooks = this.matchBooksWithPhoneticFallback(
          localAuthor.title,
          mergedWithLocal,
          localAuthor.author,
          localMeta.title,
        );

        if (matchedBooks.length > 0) {
          await this.saveBooks(
            matchedBooks,
            queryId,
            cacheKey,
            localMeta.title || formattedQuery,
            localMeta.isbn,
          );
          const endTime = Date.now();
          this.logger.log(
            `Time taken (local author): ${endTime - startTime}ms`,
          );
          const result = resolveAndGroupBooks(matchedBooks);

          try {
            await this.handleSearchLog(
              result,
              telegramId,
              formattedQuery,
              matchedBooks,
            );
          } catch (error) {
            this.logger.error(
              `Failed to log search: ${error instanceof Error ? error.message : String(error)}.`,
              error,
            );
          }
          return result;
        }
      }
    }

    // 7. Branch B: Standard / Local-ISBN-assisted bookstore search
    const primaryQuery = localMeta.title || formattedQuery;

    const primarySearches: Array<ReturnType<typeof callMultipleAPIsWithMeta>> =
      [
        callMultipleAPIsWithMeta(
          primaryQuery,
          this.apiCalls,
          API_TIMEOUT,
          this.circuitBreaker,
        ),
      ];

    if (localMeta.isbn) {
      primarySearches.push(
        callMultipleAPIsWithMeta(
          localMeta.isbn,
          this.apiCalls,
          API_TIMEOUT,
          this.circuitBreaker,
        ),
      );
    }

    const searchSummaries = await Promise.all(primarySearches);
    const multiApiSummary = searchSummaries[0];
    const combinedLiveByStore: IBookInfo[][] = searchSummaries.flatMap(
      (s) => s.resultsByStore,
    );

    const staleForFailedStores = await this.catalogCache.findFallbackForStores(
      formattedQuery,
      multiApiSummary.failedStores,
      localMeta.isbn,
    );
    const mergedResultsByStore = this.mergeWithCachedFallback(
      this.mergeWithCachedFallback(combinedLiveByStore, staleForFailedStores),
      localMeta.books,
    );

    let fuzzyBooks = this.matchBooksWithPhoneticFallback(
      formattedQuery,
      mergedResultsByStore,
      undefined,
      localMeta.title,
    );

    // 8. Secondary Fallback: Yakaboo author lookup ONLY when local author catalog missed AND direct search returned 0 results
    if (fuzzyBooks.length === 0 && !localAuthor) {
      const yakabooAuthorOutcome = await this.safeYakabooLookup('author', () =>
        this.yakabooApiService.searchByAuthor(formattedQuery),
      );

      if (yakabooAuthorOutcome.books.length > 0) {
        const highAuthorSimilarityBooks = yakabooAuthorOutcome.books.filter(
          (book) =>
            stringSimilarity(formattedQuery, book?.author || '') >
            YAKABOO_AUTHOR_SIMILARITY_THRESHOLD,
        );

        if (highAuthorSimilarityBooks.length > 0) {
          const authorsBooks = await this.getAuthorsBooks(
            highAuthorSimilarityBooks,
            formattedQuery,
          );

          if (authorsBooks && authorsBooks.length > 0) {
            await this.saveBooks(
              authorsBooks,
              queryId,
              cacheKey,
              formattedQuery,
            );
            const endTime = Date.now();
            this.logger.log(
              `Time taken (yakaboo author fallback): ${endTime - startTime}ms`,
            );
            const result = resolveAndGroupBooks(authorsBooks);

            try {
              await this.handleSearchLog(
                result,
                telegramId,
                formattedQuery,
                authorsBooks,
              );
            } catch (error) {
              this.logger.error(
                `Failed to log search: ${error instanceof Error ? error.message : String(error)}.`,
                error,
              );
            }
            return result;
          }
        }
      }
    }

    // 9. Stale catalog fallback when live search returned 0 matches
    if (fuzzyBooks.length === 0) {
      const staleAny = await this.catalogCache.findAnyCachedBooks(
        formattedQuery,
        localMeta.isbn,
      );
      if (staleAny.length > 0) {
        const matchedStale = this.matchBooksWithPhoneticFallback(
          formattedQuery,
          [staleAny],
          undefined,
          localMeta.title,
        );
        fuzzyBooks =
          matchedStale.length > 0 ? matchedStale : uniqifyBooks(staleAny);
      }
    }

    const result = resolveAndGroupBooks(fuzzyBooks);

    // 10. Keyboard Layout Auto-Fix Fallback (EN QWERTY -> UA ЙЦУКЕН) on 0 results
    if (result.length === 0 && !isLayoutRetry && normalized.layoutFallback) {
      this.logger.log(
        `[LAYOUT FALLBACK] 0 results for "${rawQuery}". Retrying once with Ukrainian layout "${normalized.layoutFallback}"`,
      );
      return this.executeSearch(telegramId, normalized.layoutFallback, true);
    }

    const endTime = Date.now();
    this.logger.log(`Time taken: ${endTime - startTime}ms`);

    await this.saveBooks(
      fuzzyBooks,
      queryId,
      cacheKey,
      formattedQuery,
      localMeta.isbn,
    );

    const uniqueBookLinks = this.getUniqueBookLinks(fuzzyBooks);
    this.logger.log(
      `Extracted ${uniqueBookLinks.length} unique book links from raw books`,
    );

    try {
      await this.handleSearchLog(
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
      );
    } catch (error) {
      this.logger.error(
        `Failed to log search: ${error instanceof Error ? error.message : String(error)}.`,
        error,
      );
    }

    return result;
  }
}

import { Injectable, Logger, HttpException, HttpStatus } from '@nestjs/common';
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
import { formatQuery } from '../common/utils/formatQuery';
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
import { removeSymbolsExceptNumbers } from './utils/getNumbersFromString';
import stringSimilarity from 'string-similarity-js';
import { YAKABOO_AUTHOR_SIMILARITY_THRESHOLD } from './constants/fuzzy-thresholds';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { CatalogCacheService } from './catalog/catalog-cache.service';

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
          return fuzzyMatching(bookTitle, result as unknown as IBookInfo[]);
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
      const fuzzyBooks = fuzzyMatching(
        title,
        result as unknown as IBookInfo[],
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

  async searchBook(telegramId: bigint, query: string) {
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

    const formattedQuery = formatQuery(query);
    const digitsOnly = removeSymbolsExceptNumbers(query);
    const probablyIsbn = digitsOnly.length === 13 || digitsOnly.length === 10;
    const cacheKey = probablyIsbn
      ? `search:${digitsOnly}`
      : `search:${formattedQuery}`;
    const startTime = Date.now();
    const queryId =
      await this.booksRepository.getOrCreateQueryId(formattedQuery);
    this.logger.log(`[SEARCH START] Key: ${cacheKey}`);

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

    const freshCatalogBooks = await this.catalogCache.findFreshBooks(
      formattedQuery,
      probablyIsbn ? digitsOnly : undefined,
    );
    if (freshCatalogBooks.length > 0) {
      const matchedCatalog = probablyIsbn
        ? uniqifyBooks(freshCatalogBooks)
        : fuzzyMatching(formattedQuery, [
            freshCatalogBooks,
          ] as unknown as IBookInfo[]);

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

    if (probablyIsbn) {
      const isbn = digitsOnly;
      const [yakabooIsbnOutcome, directIsbnSummary] = await Promise.all([
        this.safeYakabooLookup('ISBN', () =>
          this.yakabooApiService.searchByIsbn(isbn),
        ),
        callMultipleAPIsWithMeta(
          isbn,
          this.apiCalls.filter((c) => c.name !== 'Yakaboo'),
          API_TIMEOUT,
          this.circuitBreaker,
        ),
      ]);

      const resolvedTitle =
        yakabooIsbnOutcome.books[0]?.title ||
        directIsbnSummary.resultsByStore.flat()[0]?.title;

      let combinedResultsByStore: IBookInfo[][] = [
        yakabooIsbnOutcome.books,
        ...directIsbnSummary.resultsByStore,
      ];
      let failedStores = [
        ...(yakabooIsbnOutcome.failed ? ['Yakaboo'] : []),
        ...directIsbnSummary.failedStores,
      ];
      let allStoresFailed =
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

      const staleForFailed = await this.catalogCache.findFallbackForStores(
        resolvedTitle || formattedQuery,
        failedStores,
        isbn,
      );
      const mergedByStore = this.mergeWithCachedFallback(
        combinedResultsByStore,
        staleForFailed,
      );

      let fuzzyBooks = resolvedTitle
        ? fuzzyMatching(resolvedTitle, mergedByStore as unknown as IBookInfo[])
        : uniqifyBooks(mergedByStore.flat());

      if (fuzzyBooks.length === 0) {
        const anyCached = await this.catalogCache.findAnyCachedBooks(
          formattedQuery,
          isbn,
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
        isbn,
      );
      const result = resolveAndGroupBooks(fuzzyBooks);

      try {
        await this.handleSearchLog(
          result,
          telegramId,
          formattedQuery,
          fuzzyBooks,
          {
            allFailed: allStoresFailed,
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

    this.logger.log(
      `[CACHE MISS] Key: ${cacheKey}. Running parallel query across ${this.apiCalls.length} bookstores.`,
    );

    const [yakabooAuthorOutcome, multiApiSummary] = await Promise.all([
      this.safeYakabooLookup('author', () =>
        this.yakabooApiService.searchByAuthor(formattedQuery),
      ),
      callMultipleAPIsWithMeta(
        formattedQuery,
        this.apiCalls,
        API_TIMEOUT,
        this.circuitBreaker,
      ),
    ]);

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
          await this.saveBooks(authorsBooks, queryId, cacheKey, formattedQuery);
          const endTime = Date.now();
          this.logger.log(`Time taken (author): ${endTime - startTime}ms`);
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

    const staleForFailedStores = await this.catalogCache.findFallbackForStores(
      formattedQuery,
      multiApiSummary.failedStores,
    );
    const mergedResultsByStore = this.mergeWithCachedFallback(
      multiApiSummary.resultsByStore,
      staleForFailedStores,
    );

    let fuzzyBooks = fuzzyMatching(
      formattedQuery,
      mergedResultsByStore as unknown as IBookInfo[],
    );

    if (fuzzyBooks.length === 0) {
      const staleAny =
        await this.catalogCache.findAnyCachedBooks(formattedQuery);
      if (staleAny.length > 0) {
        const matchedStale = fuzzyMatching(formattedQuery, [
          staleAny,
        ] as unknown as IBookInfo[]);
        fuzzyBooks =
          matchedStale.length > 0 ? matchedStale : uniqifyBooks(staleAny);
      }
    }

    const endTime = Date.now();
    this.logger.log(`Time taken: ${endTime - startTime}ms`);

    await this.saveBooks(fuzzyBooks, queryId, cacheKey, formattedQuery);
    const result = resolveAndGroupBooks(fuzzyBooks);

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

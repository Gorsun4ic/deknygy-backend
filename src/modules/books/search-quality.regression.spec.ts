import { Logger } from '@nestjs/common';
import { BooksService } from './books.service';
import { AuthorCatalogService } from './catalog/author-catalog.service';
import { CatalogCacheService } from './catalog/catalog-cache.service';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import {
  extractCanonicalQuerySpan,
  toPhoneticKey,
} from './utils/phonetic.util';
import {
  applyMerchRankingPenalty,
  isMerchTitle,
  queryExplicitlyRequestsMerch,
} from './utils/merch-penalty.util';
import { type IBookInfo } from '../common/interfaces/api/book.info';

function createMockPipeline(options: {
  dbBooks?: Array<Record<string, unknown>>;
  authorAliases?: Array<Record<string, unknown>>;
  authors?: Array<Record<string, unknown>>;
  storeMocks?: Record<string, jest.Mock>;
  yakabooByAuthor?: jest.Mock;
}) {
  const emptySearch = () => jest.fn().mockResolvedValue([]);
  const stores = options.storeMocks ?? {};
  const yakabooSearch = stores.Yakaboo ?? emptySearch();
  const yakabooByAuthor = options.yakabooByAuthor ?? emptySearch();
  const yakabooByIsbn = emptySearch();

  const prismaMock = {
    book: {
      findMany: jest.fn().mockResolvedValue(options.dbBooks ?? []),
    },
    authorAlias: {
      findMany: jest.fn().mockResolvedValue(options.authorAliases ?? []),
    },
    author: {
      findMany: jest.fn().mockResolvedValue(options.authors ?? []),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };

  const redisService = {
    checkRateLimit: jest.fn().mockResolvedValue(true),
    getRemainingRequests: jest.fn().mockResolvedValue(19),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
  };

  const logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;

  const booksRepository = {
    getOrCreateQueryId: jest.fn().mockResolvedValue(202),
    saveBooks: jest.fn().mockResolvedValue([]),
    findBookIdsByLinks: jest.fn().mockResolvedValue(new Map()),
  };

  const searchLogService = {
    logSearch: jest.fn().mockResolvedValue(undefined),
    logUnsuccessfulSearch: jest.fn().mockResolvedValue(undefined),
  };

  const cacheLogService = {
    logCacheHit: jest.fn().mockResolvedValue(undefined),
  };

  const circuitBreaker = new StoreCircuitBreakerService();
  const catalogCache = new CatalogCacheService(
    prismaMock as never,
    redisService as never,
  );
  const authorCatalog = new AuthorCatalogService(prismaMock as never);

  const booksService = new BooksService(
    {
      search: yakabooSearch,
      searchByAuthor: yakabooByAuthor,
      searchByIsbn: yakabooByIsbn,
    } as never,
    { search: stores.Nashformat ?? emptySearch() } as never,
    { search: stores.Apriori ?? emptySearch() } as never,
    { search: stores.Vivat ?? emptySearch() } as never,
    { search: stores['Stary Lev'] ?? emptySearch() } as never,
    { search: stores.Megogo ?? emptySearch() } as never,
    { search: stores.Laboratory ?? emptySearch() } as never,
    { search: stores.KSD ?? emptySearch() } as never,
    { search: stores.ReadEat ?? emptySearch() } as never,
    { search: stores.BookYe ?? emptySearch() } as never,
    { search: stores.Knygoland ?? emptySearch() } as never,
    { search: stores.Ridnamova ?? emptySearch() } as never,
    { search: stores.Arthuss ?? emptySearch() } as never,
    logger,
    redisService as never,
    booksRepository as never,
    searchLogService as never,
    cacheLogService as never,
    circuitBreaker,
    catalogCache,
    authorCatalog,
  );

  return {
    booksService,
    booksRepository,
    searchLogService,
    yakabooSearch,
    yakabooByAuthor,
  };
}

function flattenOffers(
  grouped: Array<Record<string, { books: Record<1 | 2 | 3, IBookInfo[]> }>>,
): IBookInfo[] {
  const out: IBookInfo[] = [];
  for (const group of grouped) {
    for (const data of Object.values(group)) {
      for (const fmt of [1, 2, 3] as const) {
        out.push(...(data.books[fmt] || []));
      }
    }
  }
  return out;
}

describe('Search Quality Regression Suite (Transliteration, Typos/Merch & Author-Only)', () => {
  describe('1. Transliterated Title Fan-Out & Phonetic Relevance ("коцюбинський інтермецо")', () => {
    it('resolves canonical "Intermezzo" from local DB, fans out to Yakaboo and Megogo Books, and passes phonetic filtering for all 3 stores', async () => {
      const now = new Date();

      const vivatSearch = jest.fn().mockResolvedValue([]);
      const yakabooSearch = jest.fn().mockImplementation((q: string) => {
        if (q === 'Intermezzo') {
          return Promise.resolve([
            {
              title: 'Intermezzo',
              author: 'Михайло Коцюбинський',
              price: 215,
              link: 'https://www.yakaboo.ua/ua/intermezzo.html',
              store: 'Yakaboo',
              available: true,
              format: 1,
            },
          ]);
        }
        return Promise.resolve([]);
      });
      const megogoSearch = jest.fn().mockImplementation((q: string) => {
        if (q === 'Intermezzo') {
          return Promise.resolve([
            {
              title: 'Intermezzo',
              author: null, // store omits author in payload -> must NOT be rejected when title matches!
              price: 199,
              link: 'https://mbooks.megogo.net/ua/book/intermezzo',
              store: 'Megogo',
              available: true,
              format: 2,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const { booksService, yakabooByAuthor } = createMockPipeline({
        authorAliases: [
          {
            id: 1,
            alias: 'Коцюбинський',
            normalizedName: 'коцюбинський',
            phoneticKey: toPhoneticKey('коцюбинський'),
            author: {
              id: 10,
              canonicalName: 'Михайло Коцюбинський',
              normalizedName: 'михайло коцюбинський',
              phoneticKey: toPhoneticKey('михайло коцюбинський'),
            },
          },
        ],
        // Local DB has ONLY Vivat cached fresh (previously caused early return with only Vivat!)
        dbBooks: [
          {
            id: 501,
            title: 'Intermezzo',
            author: 'Михайло Коцюбинський',
            isbn: null,
            publisher: 'Віхола',
            link: 'https://vivat.com.ua/product/intermezzo/',
            available: true,
            updatedAt: now,
            store: { title: 'Vivat' },
            format: { title: 'Physical' },
            prices: [{ price: 240, recordedAt: now }],
          },
        ],
        storeMocks: {
          Vivat: vivatSearch,
          Yakaboo: yakabooSearch,
          Megogo: megogoSearch,
        },
      });

      const grouped = await booksService.searchBook(
        BigInt(7001),
        'коцюбинський інтермецо',
      );
      const offers = flattenOffers(grouped);
      const stores = offers.map((o) => o.store).sort();

      expect(stores).toEqual(['Megogo', 'Vivat', 'Yakaboo']);
      expect(yakabooSearch).toHaveBeenCalledWith('Intermezzo');
      expect(megogoSearch).toHaveBeenCalledWith('Intermezzo');
      expect(yakabooByAuthor).not.toHaveBeenCalled();
    });

    it('retries 0-result stores with canonical "Intermezzo" when discovered live from Vivat on Cyrillic "інтермецо"', async () => {
      const vivatSearch = jest.fn().mockImplementation((q: string) => {
        if (q === 'інтермецо') {
          return Promise.resolve([
            {
              title: 'Intermezzo',
              author: 'Михайло Коцюбинський',
              price: 240,
              link: 'https://vivat.com.ua/product/intermezzo/',
              store: 'Vivat',
              available: true,
              format: 1,
            },
          ]);
        }
        return Promise.resolve([]);
      });
      const yakabooSearch = jest.fn().mockImplementation((q: string) => {
        if (q === 'Intermezzo') {
          return Promise.resolve([
            {
              title: 'Intermezzo',
              author: 'Михайло Коцюбинський',
              price: 215,
              link: 'https://www.yakaboo.ua/ua/intermezzo.html',
              store: 'Yakaboo',
              available: true,
              format: 1,
            },
          ]);
        }
        return Promise.resolve([]);
      });
      const megogoSearch = jest.fn().mockImplementation((q: string) => {
        if (q === 'Intermezzo') {
          return Promise.resolve([
            {
              title: 'Intermezzo',
              author: 'М. Коцюбинський',
              price: 199,
              link: 'https://mbooks.megogo.net/ua/book/intermezzo',
              store: 'Megogo',
              available: true,
              format: 2,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const { booksService } = createMockPipeline({
        authorAliases: [
          {
            id: 1,
            alias: 'Коцюбинський',
            normalizedName: 'коцюбинський',
            phoneticKey: toPhoneticKey('коцюбинський'),
            author: {
              id: 10,
              canonicalName: 'Михайло Коцюбинський',
              normalizedName: 'михайло коцюбинський',
              phoneticKey: toPhoneticKey('михайло коцюбинський'),
            },
          },
        ],
        dbBooks: [],
        storeMocks: {
          Vivat: vivatSearch,
          Yakaboo: yakabooSearch,
          Megogo: megogoSearch,
        },
      });

      const grouped = await booksService.searchBook(
        BigInt(7002),
        'коцюбинський інтермецо',
      );
      const stores = flattenOffers(grouped)
        .map((o) => o.store)
        .sort();

      expect(stores).toEqual(['Megogo', 'Vivat', 'Yakaboo']);
      expect(yakabooSearch).toHaveBeenCalledWith('інтермецо');
      expect(yakabooSearch).toHaveBeenCalledWith('Intermezzo');
      expect(megogoSearch).toHaveBeenCalledWith('Intermezzo');
    });
  });

  describe('2. Typo / Series Canonical Correction & Merch Deprioritization ("гарі потер")', () => {
    it('extracts canonical "Гаррі Поттер" for "гарі потер" and ranks real books above coloring-book merch', async () => {
      const now = new Date();

      expect(
        extractCanonicalQuerySpan(
          'гарі потер',
          'Гаррі Поттер і філософський камінь',
        ),
      ).toBe('Гаррі Поттер');
      expect(
        isMerchTitle('Книга Гаррі Поттер. Гоґвортс. Офіційна розмальовка'),
      ).toBe(true);
      expect(queryExplicitlyRequestsMerch('гарі потер')).toBe(false);
      expect(queryExplicitlyRequestsMerch('гарі потер розмальовка')).toBe(true);

      const vivatSearch = jest.fn().mockImplementation((q: string) => {
        if (q === 'Гаррі Поттер') {
          return Promise.resolve([
            {
              title: 'Книга Гаррі Поттер. Гоґвортс. Офіційна розмальовка',
              author: 'Джоан Роулінг',
              price: 190,
              link: 'https://vivat.com.ua/product/hp-coloring',
              store: 'Vivat',
              available: true,
              format: 1,
            },
            {
              title: 'Гаррі Поттер і філософський камінь',
              author: 'Джоан Роулінг',
              price: 390,
              link: 'https://vivat.com.ua/product/hp-1',
              store: 'Vivat',
              available: true,
              format: 1,
            },
            {
              title: 'Гаррі Поттер і таємна кімната',
              author: 'Джоан Роулінг',
              price: 410,
              link: 'https://vivat.com.ua/product/hp-2',
              store: 'Vivat',
              available: true,
              format: 1,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const ksdSearch = jest.fn().mockImplementation((q: string) => {
        if (q === 'Гаррі Поттер') {
          return Promise.resolve([
            {
              title: 'Гаррі Поттер і філософський камінь',
              author: 'Джоан Роулінг',
              price: 380,
              link: 'https://ksd.ua/product/hp-1',
              store: 'KSD',
              available: true,
              format: 1,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const { booksService } = createMockPipeline({
        // Local DB contains the coloring book first + a real book (previously picked the coloring book!)
        dbBooks: [
          {
            id: 601,
            title: 'Книга Гаррі Поттер. Гоґвортс. Офіційна розмальовка',
            author: 'Джоан Роулінг',
            isbn: null,
            publisher: 'А-БА-БА-ГА-ЛА-МА-ГА',
            link: 'https://vivat.com.ua/product/hp-coloring',
            available: true,
            updatedAt: now,
            store: { title: 'Vivat' },
            format: { title: 'Physical' },
            prices: [{ price: 190, recordedAt: now }],
          },
          {
            id: 602,
            title: 'Гаррі Поттер і філософський камінь',
            author: 'Джоан Роулінг',
            isbn: '9789667047399',
            publisher: 'А-БА-БА-ГА-ЛА-МА-ГА',
            link: 'https://vivat.com.ua/product/hp-1',
            available: true,
            updatedAt: now,
            store: { title: 'Vivat' },
            format: { title: 'Physical' },
            prices: [{ price: 390, recordedAt: now }],
          },
        ],
        storeMocks: {
          Vivat: vivatSearch,
          KSD: ksdSearch,
        },
      });

      const grouped = await booksService.searchBook(BigInt(7003), 'гарі потер');
      const groupTitles = grouped.map((g) => Object.keys(g)[0]);

      // Stores must be queried with corrected canonical spelling "Гаррі Поттер"
      expect(vivatSearch).toHaveBeenCalledWith('Гаррі Поттер');
      expect(ksdSearch).toHaveBeenCalledWith('Гаррі Поттер');

      // Real books must appear and rank strictly ABOVE the coloring book!
      expect(groupTitles.length).toBeGreaterThanOrEqual(2);
      const coloringIndex = groupTitles.findIndex((t) =>
        t.toLowerCase().includes('розмальовка'),
      );
      const book1Index = groupTitles.findIndex((t) =>
        t.toLowerCase().includes('філософський камінь'),
      );
      const book2Index = groupTitles.findIndex((t) =>
        t.toLowerCase().includes('таємна кімната'),
      );

      expect(book1Index).toBeGreaterThanOrEqual(0);
      expect(book2Index).toBeGreaterThanOrEqual(0);
      if (coloringIndex >= 0) {
        expect(book1Index).toBeLessThan(coloringIndex);
        expect(book2Index).toBeLessThan(coloringIndex);
      }
    });

    it('does NOT penalize merch when the user explicitly searches for a coloring book', () => {
      const books: IBookInfo[] = [
        {
          title: 'Книга Гаррі Поттер. Гоґвортс. Офіційна розмальовка',
          author: 'Джоан Роулінг',
          price: 190,
          link: 'https://vivat.com.ua/product/hp-coloring',
          store: 'Vivat',
          available: true,
          format: 1,
          _titleSimilarity: 0.92,
        },
      ];

      const adjusted = applyMerchRankingPenalty(
        books,
        'гаррі поттер розмальовка',
      );
      expect(adjusted[0]._titleSimilarity).toBe(0.92);
    });
  });

  describe('3. Author-Only Search ("жадан", "орвел", "мак’явеллі")', () => {
    it('resolves surname-only "жадан" to "Сергій Жадан", fans out without title-similarity filtering, and returns books', async () => {
      const vivatSearch = jest.fn().mockImplementation((q: string) => {
        if (q === 'Сергій Жадан') {
          return Promise.resolve([
            {
              title: 'Інтернат',
              author: 'Сергій Жадан',
              price: 340,
              link: 'https://vivat.com.ua/product/internat',
              store: 'Vivat',
              available: true,
              format: 1,
            },
            {
              title: 'Ворошиловград',
              author: 'Жадан С.', // abbreviated author format -> must still match!
              price: 290,
              link: 'https://vivat.com.ua/product/voroshylovhrad',
              store: 'Vivat',
              available: true,
              format: 1,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const { booksService, yakabooByAuthor } = createMockPipeline({
        // Even with empty AuthorAlias, Author table alone resolves surname token "жадан"!
        authorAliases: [],
        authors: [
          {
            id: 21,
            canonicalName: 'Сергій Жадан',
            normalizedName: 'сергій жадан',
            phoneticKey: toPhoneticKey('сергій жадан'),
          },
        ],
        dbBooks: [],
        storeMocks: {
          Vivat: vivatSearch,
        },
      });

      const grouped = await booksService.searchBook(BigInt(7004), 'жадан');
      const titles = grouped.map((g) => Object.keys(g)[0]);

      expect(vivatSearch).toHaveBeenCalledWith('Сергій Жадан');
      expect(yakabooByAuthor).not.toHaveBeenCalled();
      expect(titles).toEqual(
        expect.arrayContaining(['Інтернат', 'Ворошиловград']),
      );
    });

    it('resolves double-letter typo "орвел" to "Джордж Орвелл" (matching both "Джордж Орвелл" and "George Orwell") and returns books', async () => {
      expect(toPhoneticKey('орвел')).toBe('orvel');
      expect(toPhoneticKey('орвелл')).toBe('orvel');
      expect(toPhoneticKey('Orwell')).toBe('orvel');

      const ksdSearch = jest.fn().mockImplementation((q: string) => {
        if (q === 'Джордж Орвелл') {
          return Promise.resolve([
            {
              title: '1984',
              author: 'Джордж Орвелл',
              price: 270,
              link: 'https://ksd.ua/product/1984',
              store: 'KSD',
              available: true,
              format: 1,
            },
            {
              title: 'Animal Farm',
              author: 'George Orwell', // English author spelling -> must match via w->v phonetic folding!
              price: 250,
              link: 'https://ksd.ua/product/animal-farm',
              store: 'KSD',
              available: true,
              format: 1,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const { booksService, yakabooByAuthor } = createMockPipeline({
        authorAliases: [],
        authors: [
          {
            id: 22,
            canonicalName: 'Джордж Орвелл',
            normalizedName: 'джордж орвелл',
            phoneticKey: toPhoneticKey('джордж орвелл'),
          },
        ],
        dbBooks: [],
        storeMocks: {
          KSD: ksdSearch,
        },
      });

      const grouped = await booksService.searchBook(BigInt(7005), 'орвел');
      const titles = grouped.map((g) => Object.keys(g)[0]);

      expect(ksdSearch).toHaveBeenCalledWith('Джордж Орвелл');
      expect(yakabooByAuthor).not.toHaveBeenCalled();
      expect(titles).toEqual(expect.arrayContaining(['1984', 'Animal Farm']));
    });

    it('resolves apostrophe variant "мак’явеллі" to "Нікколо Макіавеллі" and preserves skipAnalytics via searchAsUser', async () => {
      const vivatSearch = jest.fn().mockImplementation((q: string) => {
        if (q === 'Нікколо Макіавеллі') {
          return Promise.resolve([
            {
              title: 'Державець',
              author: 'Нікколо Макіавеллі',
              price: 320,
              link: 'https://vivat.com.ua/product/derzhavets',
              store: 'Vivat',
              available: true,
              format: 1,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const { booksService, searchLogService, booksRepository } =
        createMockPipeline({
          authorAliases: [],
          authors: [
            {
              id: 23,
              canonicalName: 'Нікколо Макіавеллі',
              normalizedName: 'нікколо макіавеллі',
              phoneticKey: toPhoneticKey('нікколо макіавеллі'),
            },
          ],
          dbBooks: [],
          storeMocks: {
            Vivat: vivatSearch,
          },
        });

      const res = await booksService.searchAsUser('мак’явеллі');

      expect(res.total_results).toBe(1);
      expect(res.results[0].title).toBe('Державець');
      expect(searchLogService.logSearch).not.toHaveBeenCalled();
      expect(booksRepository.getOrCreateQueryId).not.toHaveBeenCalled();
    });
  });
});

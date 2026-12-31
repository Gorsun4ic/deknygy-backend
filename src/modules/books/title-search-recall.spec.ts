import { Logger } from '@nestjs/common';
import { BooksService } from './books.service';
import { CatalogCacheService } from './catalog/catalog-cache.service';
import { AuthorCatalogService } from './catalog/author-catalog.service';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { QueryNormalizer } from './utils/query-normalizer';
import { normalizeString } from './utils/normalizeString';
import {
  extractCanonicalQuerySpan,
  sanitizeStoreSearchQuery,
  toPhoneticKey,
} from './utils/phonetic.util';
import { fuzzyMatching } from './lib/fuzzy-filtering/fuzzyMatching';
import { matchBooksPhonetically } from './utils/phonetic-matching.util';
import { type IBookInfo } from '../common/interfaces/api/book.info';

function flattenGroupedOffers(
  grouped: Array<Record<string, { books: Record<1 | 2 | 3, IBookInfo[]> }>>,
): IBookInfo[] {
  const offers: IBookInfo[] = [];
  for (const group of grouped) {
    for (const data of Object.values(group)) {
      for (const fmt of [1, 2, 3] as const) {
        offers.push(...(data.books[fmt] || []));
      }
    }
  }
  return offers;
}

function createTitleRecallHarness(options: {
  dbBooks?: Array<Record<string, unknown>>;
  authorAliases?: Array<Record<string, unknown>>;
  redisStore?: Map<string, string>;
  storeMocks?: Record<string, jest.Mock>;
}) {
  const emptySearch = () => jest.fn().mockResolvedValue([]);
  const stores = options.storeMocks ?? {};
  const redisStore = options.redisStore ?? new Map<string, string>();
  const dbBooks = options.dbBooks ?? [];

  const prismaMock = {
    book: {
      findMany: jest.fn().mockResolvedValue(dbBooks),
      upsert: jest.fn().mockResolvedValue({ id: 1 }),
    },
    authorAlias: {
      findMany: jest.fn().mockResolvedValue(options.authorAliases ?? []),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };

  const redisMock = {
    checkRateLimit: jest.fn().mockResolvedValue(true),
    getRemainingRequests: jest.fn().mockResolvedValue(20),
    get: jest
      .fn()
      .mockImplementation((key: string) =>
        Promise.resolve(redisStore.get(key) ?? null),
      ),
    set: jest
      .fn()
      .mockImplementation((key: string, val: string) => {
        redisStore.set(key, val);
        return Promise.resolve('OK');
      }),
    getJson: jest.fn().mockImplementation((key: string) => {
      const raw = redisStore.get(key);
      return Promise.resolve(raw ? (JSON.parse(raw) as unknown) : null);
    }),
    setJson: jest
      .fn()
      .mockImplementation((key: string, val: unknown) => {
        redisStore.set(key, JSON.stringify(val));
        return Promise.resolve(undefined);
      }),
  };

  const logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;

  const booksRepository = {
    getOrCreateQueryId: jest.fn().mockResolvedValue(1),
    saveBooks: jest.fn().mockResolvedValue([]),
    findBookIdsByLinks: jest.fn().mockResolvedValue(new Map<string, number>()),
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
    redisMock as never,
  );
  const authorCatalog = new AuthorCatalogService(prismaMock as never);

  const yakabooSearch = stores.Yakaboo ?? emptySearch();
  const nashformatSearch = stores.Nashformat ?? emptySearch();
  const aprioriSearch = stores.Apriori ?? emptySearch();
  const vivatSearch = stores.Vivat ?? emptySearch();
  const staryLevSearch = stores['Stary Lev'] ?? emptySearch();
  const megogoSearch = stores.Megogo ?? emptySearch();
  const laboratorySearch = stores.Laboratory ?? emptySearch();
  const ksdSearch = stores.KSD ?? emptySearch();
  const readeatSearch = stores.ReadEat ?? emptySearch();
  const bookYeSearch = stores.BookYe ?? emptySearch();
  const knygolandSearch = stores.Knygoland ?? emptySearch();
  const ridnamovaSearch = stores.Ridnamova ?? emptySearch();
  const arthussSearch = stores.Arthuss ?? emptySearch();

  const booksService = new BooksService(
    {
      search: yakabooSearch,
      searchByAuthor: emptySearch(),
      searchByIsbn: emptySearch(),
    } as never,
    { search: nashformatSearch } as never,
    { search: aprioriSearch } as never,
    { search: vivatSearch } as never,
    { search: staryLevSearch } as never,
    { search: megogoSearch } as never,
    { search: laboratorySearch } as never,
    { search: ksdSearch } as never,
    { search: readeatSearch } as never,
    { search: bookYeSearch } as never,
    { search: knygolandSearch } as never,
    { search: ridnamovaSearch } as never,
    { search: arthussSearch } as never,
    logger,
    redisMock as never,
    booksRepository as never,
    searchLogService as never,
    cacheLogService as never,
    circuitBreaker,
    catalogCache,
    authorCatalog,
  );

  return {
    booksService,
    prismaMock,
    redisMock,
    stores: {
      Yakaboo: yakabooSearch,
      KSD: ksdSearch,
      Vivat: vivatSearch,
      BookYe: bookYeSearch,
      ReadEat: readeatSearch,
      Knygoland: knygolandSearch,
      Megogo: megogoSearch,
      'Stary Lev': staryLevSearch,
    },
  };
}

describe('Title-Search Recall Regression ("Я бачу, вас цікавить пітьма")', () => {
  describe('1. Punctuation, Whitespace, Case & Short-Word Normalization', () => {
    it('normalizes comma, comma-less, leading newline/whitespace, and capital Я variants identically', () => {
      const withComma = 'Я бачу, вас цікавить пітьма';
      const withoutComma = 'Я бачу вас цікавить пітьма';
      const withNewline = '\nЯ бачу, вас цікавить пітьма ';
      const lowercase = 'я бачу вас цікавить пітьма';

      // normalizeString MUST lowercase before Ukrainian replacements (Я -> йа)
      expect(normalizeString(withComma)).toBe(normalizeString(lowercase));
      expect(normalizeString(withoutComma)).toBe(normalizeString(lowercase));
      expect(normalizeString(withNewline)).toBe(normalizeString(lowercase));
      expect(normalizeString('Я бачу,вас цікавить пітьма')).toBe(
        normalizeString(lowercase),
      );

      // QueryNormalizer produces identical cleaned & phonetic keys
      expect(QueryNormalizer.normalize(withComma).cleaned).toBe(lowercase);
      expect(QueryNormalizer.normalize(withoutComma).cleaned).toBe(lowercase);
      expect(QueryNormalizer.normalize(withNewline).cleaned).toBe(lowercase);

      // Store query sanitization strips punctuation/newlines while keeping apostrophes & hyphens intact
      expect(sanitizeStoreSearchQuery(withComma)).toBe(
        'Я бачу вас цікавить пітьма',
      );
      expect(sanitizeStoreSearchQuery(withNewline)).toBe(
        'Я бачу вас цікавить пітьма',
      );
      expect(sanitizeStoreSearchQuery("Мар'яна та хтось-там")).toBe(
        "Мар'яна та хтось-там",
      );

      // extractCanonicalQuerySpan MUST NOT re-inject commas into canonical store queries
      expect(
        extractCanonicalQuerySpan(lowercase, 'Я бачу, вас цікавить пітьма'),
      ).toBe('Я бачу вас цікавить пітьма');
    });
  });

  describe('2. Relevance Filtering for Varied Store Title Formatting & Editions', () => {
    const query = 'я бачу вас цікавить пітьма';
    const editions: IBookInfo[] = [
      {
        title: 'Я бачу, вас цікавить пітьма',
        author: 'Ілларіон Павлюк',
        price: 420,
        link: 'https://starylev.com.ua/ya-bachu-vas-cikavyt-pitma',
        store: 'Stary Lev',
        available: true,
        format: 1,
      },
      {
        title: 'Я бачу вас цікавить пітьма',
        author: 'Ілларіон Павлюк',
        price: 395,
        link: 'https://ksd.ua/ya-bachu-vas-cikavyt-pitma',
        store: 'KSD',
        available: true,
        format: 1,
      },
      {
        title: 'Ілларіон Павлюк. Я бачу, вас цікавить пітьма',
        author: 'Ілларіон Павлюк',
        price: 410,
        link: 'https://book-ye.com.ua/ya-bachu-author-prefix',
        store: 'BookYe',
        available: true,
        format: 1,
      },
      {
        title: 'Я бачу, вас цікавить пітьма (тверда обкладинка)',
        author: 'Ілларіон Павлюк',
        price: 460,
        link: 'https://vivat.com.ua/ya-bachu-hardcover',
        store: 'Vivat',
        available: true,
        format: 1,
      },
      {
        title: 'Я бачу, вас цікавить пітьма (електронна книга)',
        author: 'Ілларіон Павлюк',
        price: 190,
        link: 'https://yakaboo.ua/ya-bachu-ebook',
        store: 'Yakaboo',
        available: true,
        format: 2,
      },
      {
        title: 'Аудіокнига. Я бачу, вас цікавить пітьма',
        author: 'Ілларіон Павлюк',
        price: 210,
        link: 'https://megogo.net/ya-bachu-audio',
        store: 'Megogo',
        available: true,
        format: 3,
      },
      {
        title: 'Бачу, вас цікавить пітьма',
        author: 'Ілларіон Павлюк',
        price: 380,
        link: 'https://readeat.com/bachu-without-ya',
        store: 'ReadEat',
        available: true,
        format: 1,
      },
      {
        // Unrelated book by the same author MUST still be filtered out
        title: 'Білий попіл',
        author: 'Ілларіон Павлюк',
        price: 340,
        link: 'https://starylev.com.ua/bilyi-popil',
        store: 'Stary Lev',
        available: true,
        format: 1,
      },
    ];

    it('keeps every valid edition formatting variant in both fuzzyMatching and matchBooksPhonetically', () => {
      const fuzzyMatched = fuzzyMatching(query, [
        editions,
      ] as unknown as IBookInfo[]);
      const phoneticMatched = matchBooksPhonetically(query, [editions]);

      const expectedLinks = editions.slice(0, 7).map((b) => b.link);
      for (const link of expectedLinks) {
        expect(fuzzyMatched.some((b) => b.link === link)).toBe(true);
        expect(phoneticMatched.some((b) => b.link === link)).toBe(true);
      }

      // Unrelated book by same author must NOT leak into title-only search
      expect(
        fuzzyMatched.some((b) => b.link === 'https://starylev.com.ua/bilyi-popil'),
      ).toBe(false);
      expect(
        phoneticMatched.some(
          (b) => b.link === 'https://starylev.com.ua/bilyi-popil',
        ),
      ).toBe(false);
    });
  });

  describe('3. End-to-End Fan-Out Coverage & Clean Store Queries', () => {
    it.each([
      ['with comma', 'Я бачу, вас цікавить пітьма'],
      ['without comma', 'Я бачу вас цікавить пітьма'],
      ['with leading newline and whitespace', '\nЯ бачу, вас цікавить пітьма '],
    ])(
      'fans out with punctuation-free query and returns full editions for "%s" even when DB has only 2 fresh rows',
      async (_label, rawQuery) => {
        const now = new Date();
        const staleDate = new Date(Date.now() - 48 * 60 * 60 * 1000);

        // Local DB initially has ONLY 2 fresh rows (from 2 stores) + 1 stale row (from a 3rd store)
        const dbBooks = [
          {
            id: 101,
            title: 'Я бачу, вас цікавить пітьма',
            normalizedTitle: 'я бачу вас цікавит пітма', // legacy pre-fix row
            phoneticTitle: toPhoneticKey('Я бачу, вас цікавить пітьма'),
            author: 'Ілларіон Павлюк',
            isbn: null,
            publisher: 'Видавництво Старого Лева',
            link: 'https://knigoland.com.ua/ya-bachu-fresh-1',
            available: true,
            updatedAt: now,
            store: { title: 'Knygoland' },
            format: { title: 'Physical' },
            prices: [{ price: 420, recordedAt: now }],
          },
          {
            id: 102,
            title: 'Я бачу, вас цікавить пітьма',
            normalizedTitle: 'я бачу вас цікавит пітма',
            phoneticTitle: toPhoneticKey('Я бачу, вас цікавить пітьма'),
            author: 'Ілларіон Павлюк',
            isbn: null,
            publisher: 'Видавництво Старого Лева',
            link: 'https://readeat.com/ya-bachu-fresh-2',
            available: true,
            updatedAt: now,
            store: { title: 'ReadEat' },
            format: { title: 'Physical' },
            prices: [{ price: 405, recordedAt: now }],
          },
          {
            id: 103,
            title: 'Я бачу, вас цікавить пітьма (тверда обкладинка)',
            normalizedTitle: 'я бачу вас цікавит пітма тверда обкладинка',
            phoneticTitle: toPhoneticKey(
              'Я бачу, вас цікавить пітьма (тверда обкладинка)',
            ),
            author: 'Ілларіон Павлюк',
            isbn: null,
            publisher: 'Видавництво Старого Лева',
            link: 'https://starylev.com.ua/ya-bachu-stale-db',
            available: true,
            updatedAt: staleDate,
            store: { title: 'Stary Lev' },
            format: { title: 'Physical' },
            prices: [{ price: 450, recordedAt: staleDate }],
          },
        ];

        // Live stores reject punctuated queries (simulating strict store search indexes!)
        const makeStrictStore = (books: IBookInfo[]) =>
          jest.fn().mockImplementation((q: string) => {
            if (/[,\n]/.test(q)) {
              return Promise.resolve([]);
            }
            if (q.toLowerCase().includes('бачу вас цікавить пітьма')) {
              return Promise.resolve(books);
            }
            return Promise.resolve([]);
          });

        const yakabooMock = makeStrictStore([
          {
            title: 'Я бачу, вас цікавить пітьма',
            author: 'Ілларіон Павлюк',
            price: 430,
            link: 'https://yakaboo.ua/ya-bachu-print',
            store: 'Yakaboo',
            available: true,
            format: 1,
          },
          {
            title: 'Я бачу, вас цікавить пітьма (електронна книга)',
            author: 'Ілларіон Павлюк',
            price: 185,
            link: 'https://yakaboo.ua/ya-bachu-ebook',
            store: 'Yakaboo',
            available: true,
            format: 2,
          },
        ]);

        const ksdMock = makeStrictStore([
          {
            title: 'Я бачу вас цікавить пітьма',
            author: 'Ілларіон Павлюк',
            price: 399,
            link: 'https://ksd.ua/ya-bachu-no-comma',
            store: 'KSD',
            available: true,
            format: 1,
          },
        ]);

        const bookYeMock = makeStrictStore([
          {
            title: 'Ілларіон Павлюк. Я бачу, вас цікавить пітьма',
            author: 'Ілларіон Павлюк',
            price: 415,
            link: 'https://book-ye.com.ua/ya-bachu-author-prefix',
            store: 'BookYe',
            available: true,
            format: 1,
          },
        ]);

        const megogoMock = makeStrictStore([
          {
            title: 'Аудіокнига. Я бачу, вас цікавить пітьма',
            author: 'Ілларіон Павлюк',
            price: 205,
            link: 'https://megogo.net/ya-bachu-audio',
            store: 'Megogo',
            available: true,
            format: 3,
          },
        ]);

        const { booksService } = createTitleRecallHarness({
          dbBooks,
          storeMocks: {
            Yakaboo: yakabooMock,
            KSD: ksdMock,
            BookYe: bookYeMock,
            Megogo: megogoMock,
          },
        });

        const grouped = await booksService.searchBook(BigInt(777), rawQuery);
        const offers = flattenGroupedOffers(grouped);
        const offerLinks = new Set(offers.map((o) => o.link));

        // Every live store MUST have been called with a clean punctuation-free query (no comma, no newline)
        expect(yakabooMock).toHaveBeenCalled();
        for (const call of yakabooMock.mock.calls as Array<[string]>) {
          expect(call[0]).not.toMatch(/[,\n]/);
          expect(call[0].toLowerCase()).toBe('я бачу вас цікавить пітьма');
        }

        // Full multi-store, multi-format recall (far beyond the 2 initial DB rows):
        // Print + E-book + Audio + author-prefixed + comma-less + carried-over DB offers
        expect(offers.length).toBeGreaterThanOrEqual(7);
        expect(offerLinks.has('https://yakaboo.ua/ya-bachu-print')).toBe(true);
        expect(offerLinks.has('https://yakaboo.ua/ya-bachu-ebook')).toBe(true);
        expect(offerLinks.has('https://ksd.ua/ya-bachu-no-comma')).toBe(true);
        expect(
          offerLinks.has('https://book-ye.com.ua/ya-bachu-author-prefix'),
        ).toBe(true);
        expect(offerLinks.has('https://megogo.net/ya-bachu-audio')).toBe(true);
        expect(offerLinks.has('https://knigoland.com.ua/ya-bachu-fresh-1')).toBe(
          true,
        );
        expect(offerLinks.has('https://readeat.com/ya-bachu-fresh-2')).toBe(
          true,
        );
        expect(offerLinks.has('https://starylev.com.ua/ya-bachu-stale-db')).toBe(
          true,
        );
      },
    );

    it('still short-circuits from catalog cache when >= 3 distinct stores have fresh non-merch coverage and no stale gaps exist', async () => {
      const now = new Date();
      const dbBooks = [
        {
          id: 201,
          title: 'Я бачу, вас цікавить пітьма',
          normalizedTitle: normalizeString('Я бачу, вас цікавить пітьма'),
          phoneticTitle: toPhoneticKey('Я бачу, вас цікавить пітьма'),
          author: 'Ілларіон Павлюк',
          isbn: null,
          publisher: 'ВСЛ',
          link: 'https://yakaboo.ua/ya-bachu-cached',
          available: true,
          updatedAt: now,
          store: { title: 'Yakaboo' },
          format: { title: 'Physical' },
          prices: [{ price: 420, recordedAt: now }],
        },
        {
          id: 202,
          title: 'Я бачу, вас цікавить пітьма',
          normalizedTitle: normalizeString('Я бачу, вас цікавить пітьма'),
          phoneticTitle: toPhoneticKey('Я бачу, вас цікавить пітьма'),
          author: 'Ілларіон Павлюк',
          isbn: null,
          publisher: 'ВСЛ',
          link: 'https://ksd.ua/ya-bachu-cached',
          available: true,
          updatedAt: now,
          store: { title: 'KSD' },
          format: { title: 'Physical' },
          prices: [{ price: 399, recordedAt: now }],
        },
        {
          id: 203,
          title: 'Я бачу, вас цікавить пітьма',
          normalizedTitle: normalizeString('Я бачу, вас цікавить пітьма'),
          phoneticTitle: toPhoneticKey('Я бачу, вас цікавить пітьма'),
          author: 'Ілларіон Павлюк',
          isbn: null,
          publisher: 'ВСЛ',
          link: 'https://book-ye.com.ua/ya-bachu-cached',
          available: true,
          updatedAt: now,
          store: { title: 'BookYe' },
          format: { title: 'Physical' },
          prices: [{ price: 410, recordedAt: now }],
        },
      ];

      const yakabooMock = jest.fn().mockResolvedValue([]);
      const ksdMock = jest.fn().mockResolvedValue([]);

      const { booksService } = createTitleRecallHarness({
        dbBooks,
        storeMocks: { Yakaboo: yakabooMock, KSD: ksdMock },
      });

      const grouped = await booksService.searchBook(
        BigInt(888),
        'Я бачу, вас цікавить пітьма',
      );
      const offers = flattenGroupedOffers(grouped);

      expect(offers).toHaveLength(3);
      expect(yakabooMock).not.toHaveBeenCalled();
      expect(ksdMock).not.toHaveBeenCalled();
    });
  });

  describe('4. Guardrail Regression Sanity (1984 / Орвел / Жадан / Гаррі Поттер / Інтермецо)', () => {
    it('preserves canonical numeric, author, double-letter typo, and cross-script normalization', () => {
      expect(QueryNormalizer.normalize('1984').cleaned).toBe('1984');
      expect(sanitizeStoreSearchQuery('1984')).toBe('1984');
      expect(toPhoneticKey('орвел')).toBe(toPhoneticKey('Орвелл'));
      expect(toPhoneticKey('гарі потер')).toBe(toPhoneticKey('Гаррі Поттер'));
      expect(toPhoneticKey('інтермецо')).toBe(toPhoneticKey('Intermezzo'));
      expect(normalizeString('Жадан')).toBe(normalizeString('жадан'));
    });
  });
});

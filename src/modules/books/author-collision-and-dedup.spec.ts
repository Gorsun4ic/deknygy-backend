import { Logger } from '@nestjs/common';
import { BooksService } from './books.service';
import { CatalogCacheService } from './catalog/catalog-cache.service';
import { AuthorCatalogService } from './catalog/author-catalog.service';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { resolveAndGroupBooks } from './lib/merge/resolveAndGroupBooks';
import {
  areAuthorListsEquivalent,
  extractExplicitBookNumber,
  parseBookTitleForDedup,
  splitAuthorNames,
} from './lib/merge/dedup-matcher.util';
import { toPhoneticKey } from './utils/phonetic.util';
import { normalizeString } from './utils/normalizeString';
import { type IBookInfo } from '../common/interfaces/api/book.info';

type GroupedEntry = Record<
  string,
  {
    books: Record<1 | 2 | 3, IBookInfo[]>;
    _titleSimilarity?: number;
  }
>;

function extractGroupSummaries(grouped: GroupedEntry[]) {
  return grouped.map((entry) => {
    const [displayTitle, data] = Object.entries(entry)[0];
    const offers: IBookInfo[] = [
      ...(data.books[1] || []),
      ...(data.books[2] || []),
      ...(data.books[3] || []),
    ];
    return {
      displayTitle,
      offers,
      similarity: data._titleSimilarity,
    };
  });
}

function createSearchHarness(options: {
  dbBooks?: Array<Record<string, unknown>>;
  authorAliases?: Array<Record<string, unknown>>;
  storeMocks?: Record<string, jest.Mock>;
}) {
  const emptySearch = () => jest.fn().mockResolvedValue([]);
  const stores = options.storeMocks ?? {};
  const redisStore = new Map<string, string>();
  const dbBooks = options.dbBooks ?? [];

  const prismaMock = {
    book: {
      findMany: jest
        .fn()
        .mockImplementation((args?: Record<string, unknown>) => {
          const where = (args?.where ?? {}) as Record<string, unknown>;

          if (Array.isArray(where.OR)) {
            const clauses = where.OR as Array<Record<string, unknown>>;
            const matched = dbBooks.filter((row) => {
              const title = String(row.title ?? '').toLowerCase();
              const normalizedTitle = String(
                row.normalizedTitle ?? '',
              ).toLowerCase();
              const phoneticTitle = String(
                row.phoneticTitle ?? '',
              ).toLowerCase();
              const author = String(row.author ?? '').toLowerCase();
              const phoneticAuthor = String(
                row.phoneticAuthor ?? '',
              ).toLowerCase();

              return clauses.some((clause) => {
                const authorCond = clause.author as
                  | { contains?: string }
                  | undefined;
                const phonAuthorCond = clause.phoneticAuthor as
                  | { contains?: string }
                  | undefined;
                const titleCond = clause.title as
                  | { contains?: string }
                  | undefined;
                const normTitleCond = clause.normalizedTitle as
                  | { contains?: string }
                  | undefined;
                const phonTitleCond = clause.phoneticTitle as
                  | { contains?: string }
                  | undefined;

                if (authorCond?.contains) {
                  return author.includes(authorCond.contains.toLowerCase());
                }
                if (phonAuthorCond?.contains) {
                  return phoneticAuthor.includes(
                    phonAuthorCond.contains.toLowerCase(),
                  );
                }
                if (titleCond?.contains) {
                  return title.includes(titleCond.contains.toLowerCase());
                }
                if (normTitleCond?.contains) {
                  return normalizedTitle.includes(
                    normTitleCond.contains.toLowerCase(),
                  );
                }
                if (phonTitleCond?.contains) {
                  return phoneticTitle.includes(
                    phonTitleCond.contains.toLowerCase(),
                  );
                }
                return false;
              });
            });
            return Promise.resolve(matched);
          }

          return Promise.resolve(dbBooks);
        }),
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
  const yakabooAuthorSearch = stores.YakabooAuthor ?? emptySearch();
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
      searchByAuthor: yakabooAuthorSearch,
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
    authorCatalog,
    prismaMock,
    stores: {
      Yakaboo: yakabooSearch,
      YakabooAuthor: yakabooAuthorSearch,
      KSD: ksdSearch,
      Vivat: vivatSearch,
      BookYe: bookYeSearch,
      'Stary Lev': staryLevSearch,
    },
  };
}

function makeDbRow(overrides: {
  id?: number;
  title?: string;
  author?: string | null;
  price?: number;
  link?: string;
  store?: string;
  available?: boolean;
  format?: 'Physical' | 'E-book' | 'Audio';
  isbn?: string | null;
  publisher?: string | null;
  updatedAt?: Date;
}) {
  const title = overrides.title ?? 'Sample Title';
  const author = overrides.author === undefined ? 'Sample Author' : overrides.author;
  const updatedAt = overrides.updatedAt ?? new Date();
  const price = overrides.price ?? 350;

  return {
    id: overrides.id ?? Math.floor(Math.random() * 100000),
    title,
    normalizedTitle: normalizeString(title),
    phoneticTitle: toPhoneticKey(title),
    author,
    phoneticAuthor: author ? toPhoneticKey(author) : null,
    link:
      overrides.link ??
      `https://yakaboo.ua/item-${Math.random().toString(36).slice(2)}`,
    store: { title: overrides.store ?? 'Yakaboo' },
    available: overrides.available ?? true,
    format: { title: overrides.format ?? 'Physical' },
    isbn: overrides.isbn ?? null,
    publisher: overrides.publisher ?? null,
    updatedAt,
    prices: [{ price, recordedAt: updatedAt }],
  };
}

function makeAuthorAliasRow(params: {
  id: number;
  authorId: number;
  alias: string;
  canonicalName: string;
}) {
  return {
    id: params.id,
    authorId: params.authorId,
    alias: params.alias,
    normalizedName: params.alias.toLowerCase(),
    phoneticKey: toPhoneticKey(params.alias),
    author: {
      id: params.authorId,
      canonicalName: params.canonicalName,
      normalizedName: params.canonicalName.toLowerCase(),
      phoneticKey: toPhoneticKey(params.canonicalName),
    },
  };
}

describe('Author-vs-Title Collision & Book Deduplication Regression', () => {
  describe('1. Author-Only Collision ("гаррі поттер" vs legal historian Harry Potter)', () => {
    const harryPotterAuthorAliases = [
      makeAuthorAliasRow({
        id: 1,
        authorId: 901,
        alias: 'Harry Potter',
        canonicalName: 'Harry Potter',
      }),
    ];

    const legalHistorianDbRows = [
      makeDbRow({
        id: 101,
        title: 'Law, Liberty and the Constitution',
        author: 'Harry Potter',
        price: 1200,
        link: 'https://yakaboo.ua/law-liberty-and-the-constitution',
        store: 'Yakaboo',
      }),
      makeDbRow({
        id: 102,
        title: 'Alexander Paterson: Prison Reformer',
        author: 'Harry Potter',
        price: 980,
        link: 'https://yakaboo.ua/alexander-paterson-prison-reformer',
        store: 'Yakaboo',
      }),
    ];

    const rowlingDbRows = [
      makeDbRow({
        id: 201,
        title: 'Гаррі Поттер і філософський камінь',
        author: 'Дж. К. Ролінґ',
        price: 390,
        link: 'https://yakaboo.ua/harry-potter-1',
        store: 'Yakaboo',
      }),
      makeDbRow({
        id: 202,
        title: 'Гаррі Поттер і філософський камінь',
        author: 'Дж. К. Ролінґ',
        price: 375,
        link: 'https://book-ye.com.ua/harry-potter-1',
        store: 'BookYe',
      }),
      makeDbRow({
        id: 203,
        title: 'Гаррі Поттер і Таємна кімната',
        author: 'Дж. К. Ролінґ',
        price: 410,
        link: 'https://vivat.com.ua/harry-potter-2',
        store: 'Vivat',
      }),
      makeDbRow({
        id: 204,
        title: 'Гаррі Поттер і в’язень Азкабану',
        author: 'Дж. К. Ролінґ',
        price: 420,
        link: 'https://ksd.ua/harry-potter-3',
        store: 'KSD',
      }),
    ];

    it('returns J.K. Rowling Harry Potter books ranked at the top when both exist in local DB', async () => {
      const { booksService, authorCatalog } = createSearchHarness({
        authorAliases: harryPotterAuthorAliases,
        dbBooks: [...legalHistorianDbRows, ...rowlingDbRows],
        storeMocks: {
          Yakaboo: jest.fn().mockResolvedValue([
            {
              title: 'Гаррі Поттер і філософський камінь',
              author: 'Дж. К. Ролінґ',
              price: 390,
              link: 'https://yakaboo.ua/harry-potter-1',
              store: 'Yakaboo',
              available: true,
              format: 1,
            },
            {
              title: 'Гаррі Поттер і Келих вогню',
              author: 'Дж. К. Ролінґ',
              price: 450,
              link: 'https://yakaboo.ua/harry-potter-4',
              store: 'Yakaboo',
              available: true,
              format: 1,
            },
          ]),
          BookYe: jest.fn().mockResolvedValue([
            {
              title: 'Гаррі Поттер і Таємна кімната',
              author: 'Дж. К. Ролінґ',
              price: 395,
              link: 'https://book-ye.com.ua/harry-potter-2',
              store: 'BookYe',
              available: true,
              format: 1,
            },
          ]),
        },
      });

      const resolveSpy = jest.spyOn(authorCatalog, 'resolveAuthorFromQuery');

      const response = await booksService.searchBook(
        BigInt(1001),
        'гаррі поттер',
      );

      // Verify the legal historian Author WAS resolved as isAuthorOnly, then safely escaped
      expect(resolveSpy).toHaveBeenCalled();
      const resolvedAuthor = await resolveSpy.mock.results[0].value;
      expect(resolvedAuthor).toMatchObject({
        author: 'Harry Potter',
        isAuthorOnly: true,
      });

      const groups = extractGroupSummaries(
        response as unknown as GroupedEntry[],
      );
      expect(groups.length).toBeGreaterThanOrEqual(3);

      // Top results MUST be J.K. Rowling's Harry Potter series, NOT legal historian books
      const topTitles = groups.slice(0, 3).map((g) => g.displayTitle);
      for (const title of topTitles) {
        expect(title.toLowerCase()).toContain('гаррі поттер');
      }

      const rowlingGroupIndex = groups.findIndex((g) =>
        g.displayTitle.toLowerCase().includes('філософський камінь'),
      );
      expect(rowlingGroupIndex).toBeGreaterThanOrEqual(0);
      expect(rowlingGroupIndex).toBeLessThan(3);

      const legalGroupIndex = groups.findIndex((g) =>
        g.displayTitle.toLowerCase().includes('law, liberty'),
      );
      if (legalGroupIndex !== -1) {
        expect(rowlingGroupIndex).toBeLessThan(legalGroupIndex);
      }
    });

    it('escapes author-only hijack via cross-script live title probe when local DB only has the legal historian', async () => {
      const yakabooSearch = jest.fn().mockImplementation((query: string) => {
        if (query.toLowerCase().includes('гаррі поттер')) {
          return Promise.resolve([
            {
              title: 'Гаррі Поттер і філософський камінь',
              author: 'Дж. К. Ролінґ',
              price: 390,
              link: 'https://yakaboo.ua/harry-potter-1',
              store: 'Yakaboo',
              available: true,
              format: 1,
            },
            {
              title: 'Гаррі Поттер і Таємна кімната',
              author: 'Дж. К. Ролінґ',
              price: 410,
              link: 'https://yakaboo.ua/harry-potter-2',
              store: 'Yakaboo',
              available: true,
              format: 1,
            },
          ]);
        }
        return Promise.resolve([
          {
            title: 'Law, Liberty and the Constitution',
            author: 'Harry Potter',
            price: 1200,
            link: 'https://yakaboo.ua/law-liberty-and-the-constitution',
            store: 'Yakaboo',
            available: true,
            format: 1,
          },
        ]);
      });

      const bookYeSearch = jest.fn().mockImplementation((query: string) => {
        if (query.toLowerCase().includes('гаррі поттер')) {
          return Promise.resolve([
            {
              title: 'Гаррі Поттер і в’язень Азкабану',
              author: 'Дж. К. Ролінґ',
              price: 430,
              link: 'https://book-ye.com.ua/harry-potter-3',
              store: 'BookYe',
              available: true,
              format: 1,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const { booksService } = createSearchHarness({
        authorAliases: harryPotterAuthorAliases,
        dbBooks: legalHistorianDbRows,
        storeMocks: {
          Yakaboo: yakabooSearch,
          BookYe: bookYeSearch,
        },
      });

      const response = await booksService.searchBook(
        BigInt(1002),
        'гаррі поттер',
      );

      const groups = extractGroupSummaries(
        response as unknown as GroupedEntry[],
      );
      expect(groups.length).toBeGreaterThanOrEqual(2);
      expect(groups[0].displayTitle.toLowerCase()).toContain('гаррі поттер');
      expect(groups[1].displayTitle.toLowerCase()).toContain('гаррі поттер');
    });
  });

  describe('2. Real Author-Only Searches ("жадан" and "павлюк") Remain Intact', () => {
    it('routes "жадан" cleanly as author-only search even if 1-2 biographies about Zhadan exist in DB', async () => {
      const zhadanAliases = [
        makeAuthorAliasRow({
          id: 10,
          authorId: 10,
          alias: 'Жадан',
          canonicalName: 'Сергій Жадан',
        }),
      ];

      const zhadanDbRows = [
        makeDbRow({
          title: 'Інтернат',
          author: 'Сергій Жадан',
          price: 340,
          store: 'Yakaboo',
          link: 'https://yakaboo.ua/internat',
        }),
        makeDbRow({
          title: 'Ворошиловград',
          author: 'Сергій Жадан',
          price: 320,
          store: 'Vivat',
          link: 'https://vivat.com.ua/voroshylovhrad',
        }),
        makeDbRow({
          title: 'Месопотамія',
          author: 'Сергій Жадан',
          price: 360,
          store: 'BookYe',
          link: 'https://book-ye.com.ua/mesopotamiya',
        }),
        makeDbRow({
          title: 'Депеш Мод',
          author: 'Сергій Жадан',
          price: 290,
          store: 'KSD',
          link: 'https://ksd.ua/depeche-mode',
        }),
        makeDbRow({
          title: 'Арабески',
          author: 'Сергій Жадан',
          price: 350,
          store: 'Stary Lev',
          link: 'https://starylev.com.ua/arabesky',
        }),
        makeDbRow({
          title: 'Скрипниківка',
          author: 'Сергій Жадан',
          price: 310,
          store: 'Yakaboo',
          link: 'https://yakaboo.ua/skrypnykivka',
        }),
        // Even with 2 biographies by other authors mentioning "Жадан" in the title,
        // the prolific author signal MUST keep "жадан" in author-only mode!
        makeDbRow({
          title: 'Жадан: біографія',
          author: 'Інший Автор',
          price: 280,
          store: 'Yakaboo',
          link: 'https://yakaboo.ua/zhadan-bio-1',
        }),
        makeDbRow({
          title: 'Жадан у розмовах',
          author: 'Другий Автор',
          price: 290,
          store: 'Vivat',
          link: 'https://vivat.com.ua/zhadan-bio-2',
        }),
      ];

      const { booksService } = createSearchHarness({
        authorAliases: zhadanAliases,
        dbBooks: zhadanDbRows,
      });

      const response = await booksService.searchBook(BigInt(1003), 'жадан');

      const groups = extractGroupSummaries(
        response as unknown as GroupedEntry[],
      );
      const titles = groups.map((g) => g.displayTitle);
      expect(groups.length).toBeGreaterThanOrEqual(5);
      expect(titles).toEqual(
        expect.arrayContaining(['Інтернат', 'Ворошиловград', 'Месопотамія']),
      );
    });

    it('routes "павлюк" cleanly as author-only search returning Illarion Pavliuk books', async () => {
      const pavliukAliases = [
        makeAuthorAliasRow({
          id: 11,
          authorId: 11,
          alias: 'Павлюк',
          canonicalName: 'Ілларіон Павлюк',
        }),
      ];

      const pavliukDbRows = [
        makeDbRow({
          title: 'Я бачу, вас цікавить пітьма',
          author: 'Ілларіон Павлюк',
          price: 420,
          store: 'Stary Lev',
          link: 'https://starylev.com.ua/ya-bachu-vas-cikavyt-pitma',
        }),
        makeDbRow({
          title: 'Білий попіл',
          author: 'Ілларіон Павлюк',
          price: 350,
          store: 'Yakaboo',
          link: 'https://yakaboo.ua/bilyi-popil',
        }),
        makeDbRow({
          title: 'Танець недоумка',
          author: 'Ілларіон Павлюк',
          price: 380,
          store: 'BookYe',
          link: 'https://book-ye.com.ua/tanets-nedoumka',
        }),
        makeDbRow({
          title: 'Книга Еміля',
          author: 'Ілларіон Павлюк',
          price: 410,
          store: 'Vivat',
          link: 'https://vivat.com.ua/knyha-emilia',
        }),
        makeDbRow({
          title: 'Я бачу, вас цікавить пітьма',
          author: 'Ілларіон Павлюк',
          price: 400,
          store: 'KSD',
          link: 'https://ksd.ua/ya-bachu',
        }),
        makeDbRow({
          title: 'Танець недоумка',
          author: 'Ілларіон Павлюк',
          price: 370,
          store: 'Knygoland',
          link: 'https://knygoland.com.ua/tanets-nedoumka',
        }),
      ];

      const { booksService } = createSearchHarness({
        authorAliases: pavliukAliases,
        dbBooks: pavliukDbRows,
      });

      const response = await booksService.searchBook(BigInt(1004), 'павлюк');

      const groups = extractGroupSummaries(
        response as unknown as GroupedEntry[],
      );
      const titles = groups.map((g) => g.displayTitle);
      expect(groups.length).toBeGreaterThanOrEqual(4);
      expect(titles).toEqual(
        expect.arrayContaining([
          'Я бачу, вас цікавить пітьма',
          'Білий попіл',
          'Танець недоумка',
        ]),
      );
    });
  });

  describe('3. Leading English Article + Bilingual Author Deduplication', () => {
    it('merges "The Hearing Trumpet" (Леонора Каррінгтон, ISBN) with "Hearing Trumpet" (Leonora Carrington, no ISBN)', () => {
      const offers: IBookInfo[] = [
        {
          title: 'The Hearing Trumpet',
          author: 'Леонора Каррінгтон',
          isbn: '9780141187990',
          price: 540,
          link: 'https://yakaboo.ua/the-hearing-trumpet',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Hearing Trumpet',
          author: 'Leonora Carrington',
          isbn: null,
          price: 495,
          link: 'https://book-ye.com.ua/hearing-trumpet',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      const summaries = extractGroupSummaries(grouped as GroupedEntry[]);

      expect(summaries).toHaveLength(1);
      expect(summaries[0].displayTitle).toBe('The Hearing Trumpet');
      expect(summaries[0].offers).toHaveLength(2);
      expect(summaries[0].offers.some((o) => o.isbn === '9780141187990')).toBe(
        true,
      );
      expect(summaries[0].offers.map((o) => o.store).sort()).toEqual([
        'BookYe',
        'Yakaboo',
      ]);
    });
  });

  describe('4. Partial Co-Author List Deduplication', () => {
    it('merges single-author and multi-author cards with identical title and combines offers cleanly', () => {
      const title =
        'Формула: як шахраї, генії та фанати швидкості перетворили Ф-1 на глобальний феномен';
      const offers: IBookInfo[] = [
        {
          title,
          author: 'Джошуа Робінсон',
          isbn: '9786178115449',
          price: 480,
          link: 'https://yakaboo.ua/formula-f1',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title,
          author: 'Джошуа Робінсон, Джонатан Клеґґ',
          isbn: null,
          price: 455,
          link: 'https://book-ye.com.ua/formula-f1',
          store: 'BookYe',
          available: true,
          format: 1,
        },
        {
          // Duplicate URL with trailing slash / query param should collapse while keeping ISBN
          title,
          author: 'Джошуа Робінсон, Джонатан Клеґґ',
          isbn: null,
          price: 480,
          link: 'https://yakaboo.ua/formula-f1/?utm_source=test',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
      ];

      expect(splitAuthorNames('Джошуа Робінсон, Джонатан Клеґґ')).toEqual([
        'Джошуа Робінсон',
        'Джонатан Клеґґ',
      ]);
      expect(
        areAuthorListsEquivalent(
          splitAuthorNames('Джошуа Робінсон'),
          splitAuthorNames('Джошуа Робінсон, Джонатан Клеґґ'),
        ),
      ).toBe(true);

      const grouped = resolveAndGroupBooks(offers);
      const summaries = extractGroupSummaries(grouped as GroupedEntry[]);

      expect(summaries).toHaveLength(1);
      expect(summaries[0].offers).toHaveLength(2);
      expect(summaries[0].offers.some((o) => o.isbn === '9786178115449')).toBe(
        true,
      );
      expect(summaries[0].offers.map((o) => o.store).sort()).toEqual([
        'BookYe',
        'Yakaboo',
      ]);
    });
  });

  describe('5. Book-Number Suffix, Series Wrapper & Author Translit Variants', () => {
    it('merges "Анафема. Книга 1" and "Анафема" by Кері Лейк into 1 book', () => {
      const offers: IBookInfo[] = [
        {
          title: 'Анафема. Книга 1',
          author: 'Кері Лейк',
          price: 520,
          link: 'https://yakaboo.ua/anafema-1',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Анафема',
          author: 'Кері Лейк',
          price: 499,
          link: 'https://vivat.com.ua/anafema',
          store: 'Vivat',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      const summaries = extractGroupSummaries(grouped as GroupedEntry[]);

      expect(summaries).toHaveLength(1);
      expect(summaries[0].offers).toHaveLength(2);
    });

    it('merges "Пов\'язані обов\'язком. Книга 2" (Кора Рейлі) with series-wrapped title (Кора Райлі)', () => {
      const offers: IBookInfo[] = [
        {
          title: "Пов'язані обов'язком. Книга 2",
          author: 'Кора Рейлі',
          price: 390,
          link: 'https://yakaboo.ua/povyazani-obovyazkom-2',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title:
            "Пов'язані обов'язком. Хроніки мафії. Народжені у крові. Книга 2",
          author: 'Кора Райлі',
          price: 375,
          link: 'https://ksd.ua/povyazani-obovyazkom-2',
          store: 'KSD',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      const summaries = extractGroupSummaries(grouped as GroupedEntry[]);

      expect(summaries).toHaveLength(1);
      expect(summaries[0].offers).toHaveLength(2);
    });

    it('merges "Пов\'язані честю. Книга 1" (Кора Рейлі) with series-prefixed title (Кора Райлі)', () => {
      const offers: IBookInfo[] = [
        {
          title: "Пов'язані честю. Книга 1",
          author: 'Кора Рейлі',
          price: 380,
          link: 'https://yakaboo.ua/povyazani-chestyu-1',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: "Хроніки мафії. Народжені у крові. Пов'язані честю. Книга 1",
          author: 'Кора Райлі',
          price: 365,
          link: 'https://book-ye.com.ua/povyazani-chestyu-1',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      const summaries = extractGroupSummaries(grouped as GroupedEntry[]);

      expect(summaries).toHaveLength(1);
      expect(summaries[0].offers).toHaveLength(2);
    });

    it('NEVER merges conflicting explicit book numbers (Книга 1 vs Книга 2)', () => {
      expect(extractExplicitBookNumber('Анафема. Книга 1')).toBe(1);
      expect(extractExplicitBookNumber('Анафема. Книга 2')).toBe(2);
      expect(parseBookTitleForDedup('The Hearing Trumpet').dedupCoreTitle).toBe(
        'hearing trumpet',
      );

      const offers: IBookInfo[] = [
        {
          title: 'Анафема. Книга 1',
          author: 'Кері Лейк',
          price: 520,
          link: 'https://yakaboo.ua/anafema-1',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Анафема. Книга 2',
          author: 'Кері Лейк',
          price: 540,
          link: 'https://yakaboo.ua/anafema-2',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      const summaries = extractGroupSummaries(grouped as GroupedEntry[]);

      expect(summaries).toHaveLength(2);
    });

    it('NEVER merges an unnumbered title with a sequel (Книга 2)', () => {
      const offers: IBookInfo[] = [
        {
          title: 'Хроніки Амбера',
          author: 'Роджер Желязни',
          price: 420,
          link: 'https://yakaboo.ua/amber-1',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Хроніки Амбера. Книга 2',
          author: 'Роджер Желязни',
          price: 450,
          link: 'https://ksd.ua/amber-2',
          store: 'KSD',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      expect(grouped).toHaveLength(2);
    });

    it('supports matching distinct pseudonyms when linked via optional authorAliasMap', () => {
      const aliasMap = new Map<string, number>([
        ['річард бахман', 77],
        ['стівена кінга', 77],
        ['стівен кінг', 77],
      ]);

      const offers: IBookInfo[] = [
        {
          title: 'Довга прогулянка',
          author: 'Річард Бахман',
          price: 330,
          link: 'https://yakaboo.ua/long-walk-1',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Довга прогулянка',
          author: 'Стівен Кінг',
          price: 315,
          link: 'https://ksd.ua/long-walk-2',
          store: 'KSD',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers, {
        authorAliasMap: aliasMap,
      });
      expect(grouped).toHaveLength(1);
    });
  });

  describe('6. Multi-Work Compilation Protection (Do NOT Over-Merge)', () => {
    it('keeps "Культурологія" and "Культурологія. Де шукати наших історичних традицій. Дух нашої давнини" separate without shared ISBN', () => {
      const offers: IBookInfo[] = [
        {
          title: 'Культурологія',
          author: 'Дмитро Донцов',
          isbn: null,
          price: 310,
          link: 'https://yakaboo.ua/kulturolohiya',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title:
            'Культурологія. Де шукати наших історичних традицій. Дух нашої давнини',
          author: 'Дмитро Донцов',
          isbn: null,
          price: 490,
          link: 'https://book-ye.com.ua/kulturolohiya-zbirka',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      const summaries = extractGroupSummaries(grouped as GroupedEntry[]);

      expect(summaries).toHaveLength(2);
    });

    it('merges them ONLY when they explicitly share the same valid ISBN', () => {
      const offers: IBookInfo[] = [
        {
          title: 'Культурологія',
          author: 'Дмитро Донцов',
          isbn: '978-966-999-123-2',
          price: 490,
          link: 'https://yakaboo.ua/kulturolohiya-edition',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title:
            'Культурологія. Де шукати наших історичних традицій. Дух нашої давнини',
          author: 'Дмитро Донцов',
          isbn: '9789669991232',
          price: 475,
          link: 'https://book-ye.com.ua/kulturolohiya-zbirka',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      const summaries = extractGroupSummaries(grouped as GroupedEntry[]);

      expect(summaries).toHaveLength(1);
      expect(summaries[0].offers).toHaveLength(2);
    });
  });
});

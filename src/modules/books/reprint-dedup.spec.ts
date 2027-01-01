import { Logger } from '@nestjs/common';
import { BooksService } from './books.service';
import { CatalogCacheService } from './catalog/catalog-cache.service';
import { AuthorCatalogService } from './catalog/author-catalog.service';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { resolveAndGroupBooks } from './lib/merge/resolveAndGroupBooks';
import {
  hasParentheticalEditionTag,
  parseBookTitleForDedup,
  stripParentheticalEditionTags,
} from './lib/merge/dedup-matcher.util';
import { createGroupingKey } from './lib/createGroupingKey';
import { toPhoneticKey } from './utils/phonetic.util';
import { normalizeString } from './utils/normalizeString';
import { type IBookInfo } from '../common/interfaces/api/book.info';

type GroupedEntry = Record<
  string,
  {
    books: Record<1 | 2 | 3, IBookInfo[]>;
    similarity: number;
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
      similarity: data.similarity,
    };
  });
}

function makeDbBookRow(overrides: {
  id: number;
  title: string;
  author: string | null;
  isbn?: string | null;
  price: number;
  link: string;
  store?: string;
  available?: boolean;
}) {
  const now = new Date();
  return {
    id: overrides.id,
    title: overrides.title,
    normalizedTitle: normalizeString(overrides.title),
    phoneticTitle: toPhoneticKey(overrides.title),
    author: overrides.author,
    phoneticAuthor: overrides.author ? toPhoneticKey(overrides.author) : null,
    isbn: overrides.isbn ?? null,
    link: overrides.link,
    store: { title: overrides.store ?? 'Yakaboo' },
    format: { title: 'Фізична книга' },
    available: overrides.available ?? true,
    publisher: 'Наш Формат',
    lastScrapedAt: now,
    updatedAt: now,
    prices: [{ price: overrides.price, recordedAt: now }],
  };
}

function createMockSearchService(
  dbBooks: Array<ReturnType<typeof makeDbBookRow>>,
) {
  const emptySearch = () => jest.fn().mockResolvedValue([]);
  const redisStore = new Map<string, string>();
  const idByLink = new Map<string, number>();
  for (const row of dbBooks) {
    idByLink.set(row.link, row.id);
  }

  const prismaMock = {
    book: {
      findMany: jest.fn().mockResolvedValue(dbBooks),
      upsert: jest.fn().mockResolvedValue({ id: 1 }),
      delete: jest.fn(),
      deleteMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    authorAlias: {
      findMany: jest.fn().mockResolvedValue([]),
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
    set: jest.fn().mockImplementation((key: string, val: string) => {
      redisStore.set(key, val);
      return Promise.resolve('OK');
    }),
    getJson: jest.fn().mockImplementation((key: string) => {
      const raw = redisStore.get(key);
      return Promise.resolve(raw ? (JSON.parse(raw) as unknown) : null);
    }),
    setJson: jest.fn().mockImplementation((key: string, val: unknown) => {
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
    findBookIdsByLinks: jest.fn().mockResolvedValue(idByLink),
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

  const booksService = new BooksService(
    {
      search: emptySearch(),
      searchByAuthor: emptySearch(),
      searchByIsbn: emptySearch(),
    } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    logger,
    redisMock as never,
    booksRepository as never,
    searchLogService as never,
    cacheLogService as never,
    circuitBreaker,
    catalogCache,
    authorCatalog,
  );

  return { booksService, prismaMock };
}

describe('Reprint, Edition-Tag & Subtitle Deduplication (Response-Level)', () => {
  describe('1. Parenthetical edition-tag stripping (dedup key only)', () => {
    it('strips all common Ukrainian parenthetical edition/cover markers without mutating stored title', () => {
      const tags = [
        '(нова обкл.)',
        '(нова обкладинка)',
        '(тверда обкл.)',
        '(тверда обкладинка)',
        "(м'яка обкл.)",
        "(м'яка обкладинка)",
        '(м’яка обкладинка)',
        '(нове видання)',
        '(перевидання)',
        '(подарункове видання)',
        '(лімітоване видання)',
        '(кінообкладинка)',
        '(суперобкладинка)',
      ];

      for (const tag of tags) {
        const raw = `Чому нації занепадають? ${tag}`;
        expect(hasParentheticalEditionTag(raw)).toBe(true);
        expect(stripParentheticalEditionTags(raw)).toBe(
          'Чому нації занепадають?',
        );

        const parsed = parseBookTitleForDedup(raw);
        expect(parsed.rawTitle).toBe(raw);
        expect(parsed.dedupCoreTitle).toBe(
          normalizeString('Чому нації занепадають?'),
        );

        const book: IBookInfo = {
          title: raw,
          author: 'Джеймс Робінсон',
          price: 260,
          link: `https://example.com/${encodeURIComponent(tag)}`,
          store: 'Yakaboo',
          available: true,
          format: 1,
        };
        const key = createGroupingKey(book);
        expect(key).toBe(
          `${normalizeString('Чому нації занепадають?')}___${normalizeString('Джеймс Робінсон')}`,
        );
        // Stored display title must NOT be mutated
        expect(book.title).toBe(raw);
      }
    });
  });

  describe('2. Observed Case: "Чому нації занепадають?" across different reprint ISBNs', () => {
    const buildObservedOffers = (): IBookInfo[] => {
      const reprintOffers: IBookInfo[] = [
        {
          id: '101',
          title: 'Чому нації занепадають? (нова обкл.)',
          author: 'Джеймс Робінсон, Дарон Аджемоґлу',
          isbn: '9786178115357',
          price: 260,
          link: 'https://book-ye.com.ua/chomu-natsiyi-new-cover-1',
          store: 'BookYe',
          available: true,
          format: 1,
          _titleSimilarity: 1,
        },
        {
          id: '102',
          title: 'Чому нації занепадають? (нова обкл.)',
          author: 'Джеймс Робінсон, Дарон Аджемоґлу',
          isbn: '9786178115357',
          price: 295,
          link: 'https://yakaboo.ua/chomu-natsiyi-new-cover-2',
          store: 'Yakaboo',
          available: true,
          format: 1,
          _titleSimilarity: 1,
        },
      ];

      const primaryOffers: IBookInfo[] = Array.from({ length: 17 }, (_, i) => ({
        id: String(200 + i),
        title: 'Чому нації занепадають? Походження влади, багатства і бідності',
        author: 'Джеймс Робінсон',
        isbn: '9786177279333',
        price: 330 + i * 15,
        link: `https://store-${i + 1}.ua/chomu-natsiyi-full-${i + 1}`,
        store: `Store${i + 1}`,
        available: true,
        format: 1,
        _titleSimilarity: 0.95,
      }));

      return [...reprintOffers, ...primaryOffers];
    };

    it('merges 2-offer reprint (ISBN 9786178115357) and 17-offer edition (ISBN 9786177279333) into 1 group with 19 offers sorted ascending by price (260 UAH first)', () => {
      const grouped = resolveAndGroupBooks(buildObservedOffers());
      const summaries = extractGroupSummaries(grouped);

      expect(summaries).toHaveLength(1);
      expect(summaries[0].displayTitle).toBe(
        'Чому нації занепадають? Походження влади, багатства і бідності',
      );
      expect(summaries[0].offers).toHaveLength(19);
      expect(summaries[0].offers[0].price).toBe(260);
      expect(summaries[0].offers[1].price).toBe(295);
      expect(summaries[0].offers[2].price).toBe(330);
    });

    it('returns 1 combined searchAsUser card with primary id/isbn/clean title, all 19 offers, 260 UAH first, and never mutates DB Book rows', async () => {
      const dbRows = buildObservedOffers().map((offer, idx) =>
        makeDbBookRow({
          id: Number(offer.id ?? idx + 1),
          title: offer.title,
          author: offer.author,
          isbn: offer.isbn,
          price: offer.price,
          link: offer.link,
          store: offer.store,
          available: offer.available,
        }),
      );

      const { booksService, prismaMock } = createMockSearchService(dbRows);
      const response = await booksService.searchAsUser(
        'Чому нації занепадають',
      );

      expect(response.total_results).toBe(1);
      expect(response.results).toHaveLength(1);

      const card = response.results[0];
      expect(card.title).toBe(
        'Чому нації занепадають? Походження влади, багатства і бідності',
      );
      // Primary card's canonical ISBN and ID preserved (17-offer clean full edition)
      expect(card.isbn).toBe('9786177279333');
      expect(Number(card.id)).toBeGreaterThanOrEqual(200);
      expect(Number(card.id)).toBeLessThan(217);
      // All 19 offers combined, sorted ascending by in-stock price, 260 UAH ranked first
      expect(card.offers).toHaveLength(19);
      expect(card.min_price).toBe(260);
      expect(card.offers[0].price).toBe(260);
      expect(card.offers[0].in_stock).toBe(true);
      expect(card.offers[1].price).toBe(295);
      expect(card.offers[2].price).toBe(330);

      // Guardrail: DB Book rows with different ISBNs are NEVER deleted or merged in PostgreSQL
      expect(prismaMock.book.delete).not.toHaveBeenCalled();
      expect(prismaMock.book.deleteMany).not.toHaveBeenCalled();
      expect(prismaMock.book.update).not.toHaveBeenCalled();
      expect(prismaMock.book.updateMany).not.toHaveBeenCalled();
    });

    it('deduplicates identical canonical store URLs when combining offers across reprints', () => {
      const offers: IBookInfo[] = [
        {
          title: 'Чому нації занепадають? (нова обкл.)',
          author: 'Джеймс Робінсон, Дарон Аджемоґлу',
          isbn: '9786178115357',
          price: 260,
          link: 'https://www.yakaboo.ua/chomu-natsiyi?utm_source=tg',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title:
            'Чому нації занепадають? Походження влади, багатства і бідності',
          author: 'Джеймс Робінсон',
          isbn: '9786177279333',
          price: 340,
          link: 'https://yakaboo.ua/chomu-natsiyi/',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title:
            'Чому нації занепадають? Походження влади, багатства і бідності',
          author: 'Джеймс Робінсон',
          isbn: '9786177279333',
          price: 350,
          link: 'https://book-ye.com.ua/chomu-natsiyi',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      const summaries = extractGroupSummaries(grouped);

      expect(summaries).toHaveLength(1);
      expect(summaries[0].offers).toHaveLength(2);
    });
  });

  describe('3. Colon (":") Subtitle Rule & Short-Title Length/Word Guard', () => {
    it('does NOT falsely merge single-word short base title "Формула" (7 chars, 1 word) with "Формула: як шахраї..."', () => {
      const offers: IBookInfo[] = [
        {
          title:
            'Формула: як шахраї, генії та фанати швидкості перетворили Ф-1 на глобальний феномен',
          author: 'Джошуа Робінсон, Джонатан Клеґґ',
          isbn: '9786178115104',
          price: 450,
          link: 'https://yakaboo.ua/formula-f1',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Формула',
          author: 'Джошуа Робінсон',
          isbn: '9786178115999',
          price: 290,
          link: 'https://book-ye.com.ua/formula-short',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      const summaries = extractGroupSummaries(grouped);

      expect(summaries).toHaveLength(2);
    });

    it('merges cleanly on ":" when base title has >= 8 chars (e.g. "Антикрихкість") or >= 2 words (e.g. "Чорний лебідь")', () => {
      const longSingleWordOffers: IBookInfo[] = [
        {
          title: 'Антикрихкість: Про (не)вразливе у реальному житті',
          author: 'Насім Ніколас Талеб',
          isbn: '9786177552658',
          price: 490,
          link: 'https://yakaboo.ua/antykryhkist-full',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Антикрихкість (нове видання)',
          author: 'Насім Талеб',
          isbn: '9786178115005',
          price: 380,
          link: 'https://book-ye.com.ua/antykryhkist-new',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ];

      const twoWordOffers: IBookInfo[] = [
        {
          title: 'Чорний лебідь: Про (не)ймовірне у реальному житті',
          author: 'Насім Ніколас Талеб',
          isbn: '9786177552665',
          price: 470,
          link: 'https://yakaboo.ua/chornyi-lebid-full',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Чорний лебідь (тверда обкладинка)',
          author: 'Насім Ніколас Талеб',
          isbn: '9786178115012',
          price: 390,
          link: 'https://vivat.com.ua/chornyi-lebid-hc',
          store: 'Vivat',
          available: true,
          format: 1,
        },
      ];

      const groupedSingle = resolveAndGroupBooks(longSingleWordOffers);
      const summariesSingle = extractGroupSummaries(groupedSingle);
      expect(summariesSingle).toHaveLength(1);
      expect(summariesSingle[0].displayTitle).toBe(
        'Антикрихкість: Про (не)вразливе у реальному житті',
      );
      expect(summariesSingle[0].offers).toHaveLength(2);
      expect(summariesSingle[0].offers[0].price).toBe(380);

      const groupedTwo = resolveAndGroupBooks(twoWordOffers);
      const summariesTwo = extractGroupSummaries(groupedTwo);
      expect(summariesTwo).toHaveLength(1);
      expect(summariesTwo[0].displayTitle).toBe(
        'Чорний лебідь: Про (не)ймовірне у реальному житті',
      );
      expect(summariesTwo[0].offers).toHaveLength(2);
      expect(summariesTwo[0].offers[0].price).toBe(390);
    });
  });

  describe('4. Compilation & Volume Separation Guardrails', () => {
    it('keeps "Культурологія" and "Культурологія. Де шукати наших історичних традицій. Дух нашої давнини" separate (never splits on ".")', () => {
      const offers: IBookInfo[] = [
        {
          title: 'Культурологія',
          author: 'Дмитро Донцов',
          isbn: '9786177279005',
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
          isbn: '9786177279012',
          price: 490,
          link: 'https://book-ye.com.ua/kulturolohiya-zbirka',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      const summaries = extractGroupSummaries(grouped);

      expect(summaries).toHaveLength(2);
    });

    it('keeps "Голодні ігри. Книга 1" and "Голодні ігри. Книга 2" (and Том 1 vs Том 2) as 2 separate results', () => {
      const hungerGamesOffers: IBookInfo[] = [
        {
          title: 'Голодні ігри. Книга 1',
          author: 'Сюзанна Коллінз',
          isbn: '9789661490009',
          price: 320,
          link: 'https://yakaboo.ua/hunger-games-1',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Голодні ігри. Книга 2',
          author: 'Сюзанна Коллінз',
          isbn: '9789661490016',
          price: 340,
          link: 'https://book-ye.com.ua/hunger-games-2',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ];

      const groupedBooks = resolveAndGroupBooks(hungerGamesOffers);
      expect(extractGroupSummaries(groupedBooks)).toHaveLength(2);

      const volumeOffers: IBookInfo[] = [
        {
          title: 'Відьмак: Том 1 (нова обкл.)',
          author: 'Анджей Сапковський',
          isbn: '9786171200012',
          price: 350,
          link: 'https://yakaboo.ua/witcher-vol-1',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Відьмак: Том 2',
          author: 'Анджей Сапковський',
          isbn: '9786171200029',
          price: 370,
          link: 'https://book-ye.com.ua/witcher-vol-2',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ];

      const groupedVolumes = resolveAndGroupBooks(volumeOffers);
      expect(extractGroupSummaries(groupedVolumes)).toHaveLength(2);
    });
  });
});

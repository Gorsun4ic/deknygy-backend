import { Logger } from '@nestjs/common';
import { BooksService } from './books.service';
import { CatalogCacheService } from './catalog/catalog-cache.service';
import { AuthorCatalogService } from './catalog/author-catalog.service';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { resolveAndGroupBooks } from './lib/merge/resolveAndGroupBooks';
import {
  canonicalFormatToCode,
  canonicalizeOfferUrl,
  classifyOfferFormat,
  compareOffersPaperFirst,
  computePaperFirstMinPrice,
  deduplicateOffersByCanonicalUrl,
  resolveFormatConflict,
} from './utils/offer-format.util';
import { mapNashformatResponseToBookInfo } from '../search-providers/nashformat/lib/formatApiResponse';
import { mapYakabooResponseToBookInfo } from '../search-providers/yakaboo-api/lib/formatApiResponse';
import { selectLowestValidInStockOffer } from '../price-alerts/price-alerts.service';
import { type IBookInfo } from '../common/interfaces/api/book.info';

function createMockLogger(): Logger {
  return {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;
}

function createBooksServiceHarness(overrides?: {
  yakabooSearch?: jest.Mock;
  nashformatSearch?: jest.Mock;
  bookYeSearch?: jest.Mock;
  vivatSearch?: jest.Mock;
}) {
  const emptySearch = () => jest.fn().mockResolvedValue([]);
  const prismaMock = {
    book: { findMany: jest.fn().mockResolvedValue([]) },
    authorAlias: { findMany: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const redisMock = {
    checkRateLimit: jest.fn().mockResolvedValue(true),
    getRemainingRequests: jest.fn().mockResolvedValue(20),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
  };
  const booksRepository = {
    getOrCreateQueryId: jest.fn().mockResolvedValue(1),
    saveBooks: jest.fn().mockResolvedValue([]),
    findBookIdsByLinks: jest.fn().mockResolvedValue(new Map()),
    findPublishersByIsbns: jest.fn().mockResolvedValue(new Map()),
  };
  const searchLogService = {
    logSearch: jest.fn().mockResolvedValue(undefined),
    logUnsuccessfulSearch: jest.fn().mockResolvedValue(undefined),
  };
  const cacheLogService = {
    logCacheHit: jest.fn().mockResolvedValue(undefined),
  };
  const logger = createMockLogger();
  const circuitBreaker = new StoreCircuitBreakerService();
  const catalogCache = new CatalogCacheService(
    prismaMock as never,
    redisMock as never,
  );
  const authorCatalog = new AuthorCatalogService(prismaMock as never);

  return new BooksService(
    {
      search: overrides?.yakabooSearch ?? emptySearch(),
      searchByIsbn: emptySearch(),
      searchByAuthor: emptySearch(),
    } as never,
    { search: overrides?.nashformatSearch ?? emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: overrides?.vivatSearch ?? emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: emptySearch() } as never,
    { search: overrides?.bookYeSearch ?? emptySearch() } as never,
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
}

describe('E-book/Audio Format Classification, Canonical URL Dedup & Paper-First Sorting', () => {
  describe('1. Deterministic offer format classification (classifyOfferFormat & adapters)', () => {
    it('classifies https://nashformat.ua/products/ebook-derzhavets-622451 as "ebook", not "paper"', () => {
      expect(
        classifyOfferFormat({
          title: 'Державець',
          url: 'https://nashformat.ua/products/ebook-derzhavets-622451',
          format: 1,
        }),
      ).toBe('ebook');

      // Also verified through Nashformat adapter formatter
      const parsed = mapNashformatResponseToBookInfo([
        {
          data: {
            title: 'Державець',
            author: 'Нікколо Макіавеллі',
            link: 'products/ebook-derzhavets-622451',
            price: '28',
            available: true,
            format: 1,
          },
        } as never,
      ]);
      expect(parsed).toHaveLength(1);
      expect(parsed[0].link).toBe(
        'https://nashformat.ua/products/ebook-derzhavets-622451',
      );
      expect(parsed[0].format).toBe(2); // E-book, NOT 1 (Paper)

      // Also verified through resolveAndGroupBooks even if raw offer claimed format: 1
      const grouped = resolveAndGroupBooks([
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 28,
          link: 'https://nashformat.ua/products/ebook-derzhavets-622451',
          store: 'Nashformat',
          available: true,
          format: 1,
        },
      ]);
      const groupData = Object.values(grouped[0])[0];
      expect(groupData.books[1]).toHaveLength(0);
      expect(groupData.books[2]).toHaveLength(1);
      expect(groupData.books[2][0].format).toBe(2);
    });

    it('detects all required e-book URL and title markers (case-insensitive)', () => {
      const ebookUrls = [
        'https://store.ua/ebook/derzhavets',
        'https://store.ua/products/ebook-derzhavets-123',
        'https://store.ua/catalog/e-book-derzhavets',
        'https://store.ua/books/elektronna-knyha-derzhavets',
        'https://store.ua/books/el-kniga-derzhavets',
        'https://store.ua/digital/derzhavets',
        'https://store.ua/books/derzhavets-fb2',
        'https://store.ua/books/derzhavets.epub',
        'https://store.ua/books/derzhavets-pdf',
      ];
      for (const url of ebookUrls) {
        expect(
          classifyOfferFormat({ title: 'Державець', url, format: 1 }),
        ).toBe('ebook');
      }

      const ebookTitles = [
        'Державець. Електронна книга',
        'Державець (е-книга)',
        'The Prince EBOOK',
        'The Prince (E-Book)',
        'Державець (EPUB)',
        'Державець (fb2)',
        'Державець (PDF)',
      ];
      for (const title of ebookTitles) {
        expect(
          classifyOfferFormat({
            title,
            url: 'https://store.ua/book/123',
            format: 1,
          }),
        ).toBe('ebook');
      }
    });

    it('detects audio URL and title markers and defaults clean offers to adapter format / paper', () => {
      expect(
        classifyOfferFormat({
          title: 'Державець',
          url: 'https://store.ua/products/audiobook-derzhavets-123',
          format: 1,
        }),
      ).toBe('audio');
      expect(
        classifyOfferFormat({
          title: 'Державець',
          url: 'https://store.ua/products/audio-derzhavets-123',
          format: 1,
        }),
      ).toBe('audio');
      expect(
        classifyOfferFormat({
          title: 'Державець. Аудіокнига',
          url: 'https://store.ua/book/123',
          format: 1,
        }),
      ).toBe('audio');
      expect(
        classifyOfferFormat({
          title: 'Державець (аудіо)',
          url: 'https://store.ua/book/123',
          format: 1,
        }),
      ).toBe('audio');

      // Preserves adapter format when no URL/title override matches
      expect(
        classifyOfferFormat({
          title: 'Державець',
          url: 'https://yakaboo.ua/derzhavec-1886653.html',
          format: 2,
        }),
      ).toBe('ebook');

      // Defaults to paper when no format or markers exist
      expect(
        classifyOfferFormat({
          title: 'Державець',
          url: 'https://book-ye.com.ua/catalog/derzhavets-paper',
        }),
      ).toBe('paper');
    });

    it('applies classifyOfferFormat inside Yakaboo adapter formatter as well', () => {
      const yakabooItems = mapYakabooResponseToBookInfo([
        {
          source: {
            title: 'Державець (Електронна книга)',
            slug: 'ua/derzhavec-1886653',
            price: 28,
            stock: [{ is_in_stock: true }],
            book_publisher_label: [{ label: 'Фоліо' }],
            author_label: [{ label: 'Нікколо Макіавеллі' }],
            book_publication_label: [{ option_id: 23769 }],
          },
        } as never,
      ]);
      expect(yakabooItems).toHaveLength(1);
      expect(yakabooItems[0].format).toBe(2);
      expect(yakabooItems[0].publisher).toBe('Фоліо');
    });
  });

  describe('2. Canonical URL deduplication & format conflict resolution', () => {
    it('canonicalizes www., duplicate slashes, trailing slash, tracking params, and Yakaboo /ua/ or /ru/ prefix', () => {
      expect(
        canonicalizeOfferUrl(
          'https://www.yakaboo.ua/ua/derzhavec-1886653.html?utm_source=tg&fbclid=abc123',
        ),
      ).toBe('yakaboo.ua/derzhavec-1886653.html');

      expect(
        canonicalizeOfferUrl('https://yakaboo.ua//ru//derzhavec-1886653.html/'),
      ).toBe('yakaboo.ua/derzhavec-1886653.html');

      expect(
        canonicalizeOfferUrl('https://yakaboo.ua/derzhavec-1886653.html'),
      ).toBe('yakaboo.ua/derzhavec-1886653.html');
    });

    it('collapses www.yakaboo.ua/ua/... (paper) and yakaboo.ua/... (ebook, publisher: "Фоліо") into 1 ebook offer preserving publisher', () => {
      expect(resolveFormatConflict('paper', 'ebook')).toBe('ebook');
      expect(resolveFormatConflict('ebook', 'paper')).toBe('ebook');
      expect(resolveFormatConflict('paper', 'audio')).toBe('audio');

      const duplicateYakabooOffers: IBookInfo[] = [
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 28,
          link: 'https://www.yakaboo.ua/ua/derzhavec-1886653.html',
          store: 'Yakaboo',
          available: true,
          format: 1, // Paper (stale/misclassified)
          publisher: null,
        },
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 28,
          link: 'https://yakaboo.ua/derzhavec-1886653.html',
          store: 'Yakaboo',
          available: true,
          format: 2, // E-book
          publisher: 'Фоліо',
        },
      ];

      // 1) Direct utility
      const deduped = deduplicateOffersByCanonicalUrl(duplicateYakabooOffers);
      expect(deduped).toHaveLength(1);
      expect(deduped[0].format).toBe(canonicalFormatToCode('ebook'));
      expect(deduped[0].publisher).toBe('Фоліо');

      // 2) Grouping pipeline (resolveAndGroupBooks)
      const grouped = resolveAndGroupBooks(duplicateYakabooOffers);
      expect(grouped).toHaveLength(1);
      const groupData = Object.values(grouped[0])[0];
      expect(groupData.books[1]).toHaveLength(0); // Never leaks into paper bucket
      expect(groupData.books[2]).toHaveLength(1);
      expect(groupData.books[2][0].format).toBe(2);
      expect(groupData.books[2][0].publisher).toBe('Фоліо');
    });
  });

  describe('3. Paper-first sorting, minPrice, and Price-Drop Alerts selection (paper + e-book present)', () => {
    it('sets min_price = 180 and ranks the 180 UAH paper offer #1 even when 28 UAH e-books exist (full searchAsUser scenario)', async () => {
      const yakabooSearch = jest.fn().mockResolvedValue([
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 28,
          link: 'https://www.yakaboo.ua/ua/derzhavec-1886653.html',
          store: 'Yakaboo',
          available: true,
          format: 1,
          publisher: null,
        },
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 28,
          link: 'https://yakaboo.ua/derzhavec-1886653.html',
          store: 'Yakaboo',
          available: true,
          format: 2,
          publisher: 'Фоліо',
        },
      ]);
      const nashformatSearch = jest.fn().mockResolvedValue([
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 28,
          link: 'https://nashformat.ua/products/ebook-derzhavets-622451',
          store: 'Nashformat',
          available: true,
          format: 1, // Even if adapter forgot to mark as e-book
          publisher: 'Наш формат',
        },
      ]);
      const bookYeSearch = jest.fn().mockResolvedValue([
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 180,
          link: 'https://book-ye.com.ua/catalog/derzhavets-180',
          store: 'BookYe',
          available: true,
          format: 1,
          publisher: 'Фоліо',
        },
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 215,
          link: 'https://book-ye.com.ua/catalog/derzhavets-215',
          store: 'BookYe',
          available: true,
          format: 1,
          publisher: 'Фоліо',
        },
      ]);

      const service = createBooksServiceHarness({
        yakabooSearch,
        nashformatSearch,
        bookYeSearch,
      });

      const response = await service.searchAsUser('Державець');
      expect(response.results).toHaveLength(1);

      const card = response.results[0];
      expect(card.min_price).toBe(180);
      // 2 paper offers (180, 215) + 1 collapsed Yakaboo ebook (28) + 1 Nashformat ebook (28) = 4 offers
      expect(card.offers).toHaveLength(4);

      // Paper offers ranked first ascending by price
      expect(card.offers[0]).toMatchObject({
        store_name: 'BookYe',
        price: 180,
        in_stock: true,
        format: 1,
      });
      expect(card.offers[1]).toMatchObject({
        store_name: 'BookYe',
        price: 215,
        in_stock: true,
        format: 1,
      });

      // E-books ranked after paper offers, with Yakaboo collapsed into 1 ebook preserving publisher "Фоліо"
      const ebookOffers = card.offers.slice(2);
      expect(ebookOffers.every((o) => o.format === 2)).toBe(true);
      const yakabooOffers = card.offers.filter(
        (o) => o.store_name === 'Yakaboo',
      );
      expect(yakabooOffers).toHaveLength(1);
      expect(yakabooOffers[0].format).toBe(2);
      expect(yakabooOffers[0].publisher).toBe('Фоліо');

      const nashformatOffer = card.offers.find(
        (o) => o.store_name === 'Nashformat',
      );
      expect(nashformatOffer?.format).toBe(2);
    });

    it('sorts offers strictly paper -> ebook -> audio -> out-of-stock -> null price', () => {
      const sorted = [
        {
          price: null,
          in_stock: true,
          format: 1 as const,
          url: 'https://a/null',
        },
        {
          price: 90,
          in_stock: false,
          format: 1 as const,
          url: 'https://a/oos',
        },
        {
          price: 45,
          in_stock: true,
          format: 3 as const,
          url: 'https://a/audio',
        },
        {
          price: 28,
          in_stock: true,
          format: 2 as const,
          url: 'https://a/ebook',
        },
        { price: 220, in_stock: true, format: 1 as const, url: 'https://a/p2' },
        { price: 180, in_stock: true, format: 1 as const, url: 'https://a/p1' },
      ].sort(compareOffersPaperFirst);

      expect(sorted.map((o) => o.url)).toEqual([
        'https://a/p1',
        'https://a/p2',
        'https://a/ebook',
        'https://a/audio',
        'https://a/oos',
        'https://a/null',
      ]);
      expect(computePaperFirstMinPrice(sorted)).toBe(180);
    });

    it('selects the 180 UAH paper offer in Price-Drop Alerts even when 28 UAH e-books and duplicate Yakaboo URLs exist', () => {
      const selected = selectLowestValidInStockOffer([
        {
          price: 28,
          in_stock: true,
          store_name: 'Yakaboo',
          url: 'https://www.yakaboo.ua/ua/derzhavec-1886653.html',
          format: 'Physical',
        },
        {
          price: 28,
          in_stock: true,
          store_name: 'Yakaboo',
          url: 'https://yakaboo.ua/derzhavec-1886653.html',
          format: 'E-book',
        },
        {
          price: 28,
          in_stock: true,
          store_name: 'Nashformat',
          url: 'https://nashformat.ua/products/ebook-derzhavets-622451',
          format: 'Physical',
        },
        {
          price: 180,
          in_stock: true,
          store_name: 'BookYe',
          url: 'https://book-ye.com.ua/catalog/derzhavets-180',
          format: 'Physical',
        },
      ]);

      expect(selected).toEqual({
        price: 180,
        store_name: 'BookYe',
        store_url: 'https://book-ye.com.ua/catalog/derzhavets-180',
      });
    });
  });

  describe('4. E-book-only fallback (0 valid in-stock paper offers)', () => {
    it('sets min_price from cheapest in-stock e-book and ranks it #1 when zero in-stock paper offers exist', async () => {
      const yakabooSearch = jest.fn().mockResolvedValue([
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 49,
          link: 'https://yakaboo.ua/derzhavec-ebook-49.html',
          store: 'Yakaboo',
          available: true,
          format: 2,
          publisher: 'Фоліо',
        },
      ]);
      const nashformatSearch = jest.fn().mockResolvedValue([
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 28,
          link: 'https://nashformat.ua/products/ebook-derzhavets-622451',
          store: 'Nashformat',
          available: true,
          format: 2,
          publisher: 'Наш формат',
        },
      ]);
      const bookYeSearch = jest.fn().mockResolvedValue([
        {
          title: 'Державець',
          author: 'Нікколо Макіавеллі',
          price: 180,
          link: 'https://book-ye.com.ua/catalog/derzhavets-oos',
          store: 'BookYe',
          available: false, // Out-of-stock paper offer
          format: 1,
          publisher: 'Фоліо',
        },
      ]);

      const service = createBooksServiceHarness({
        yakabooSearch,
        nashformatSearch,
        bookYeSearch,
      });

      const response = await service.searchAsUser('Державець');
      expect(response.results).toHaveLength(1);

      const card = response.results[0];
      expect(card.min_price).toBe(28);
      expect(card.offers[0]).toMatchObject({
        store_name: 'Nashformat',
        price: 28,
        in_stock: true,
        format: 2,
      });
      expect(card.offers[1]).toMatchObject({
        store_name: 'Yakaboo',
        price: 49,
        in_stock: true,
        format: 2,
      });
      expect(card.offers[2]).toMatchObject({
        store_name: 'BookYe',
        price: 180,
        in_stock: false,
        format: 1,
      });

      // Also verified in Price-Drop Alerts evaluator when only e-books are in stock
      const alertOffer = selectLowestValidInStockOffer([
        {
          price: 180,
          in_stock: false,
          store_name: 'BookYe',
          url: 'https://book-ye.com.ua/catalog/derzhavets-oos',
          format: 'Physical',
        },
        {
          price: 49,
          in_stock: true,
          store_name: 'Yakaboo',
          url: 'https://yakaboo.ua/derzhavec-ebook-49.html',
          format: 'E-book',
        },
        {
          price: 28,
          in_stock: true,
          store_name: 'Nashformat',
          url: 'https://nashformat.ua/products/ebook-derzhavets-622451',
        },
      ]);
      expect(alertOffer).toEqual({
        price: 28,
        store_name: 'Nashformat',
        store_url: 'https://nashformat.ua/products/ebook-derzhavets-622451',
      });
    });
  });
});

import { Logger } from '@nestjs/common';
import { BooksService } from './books.service';
import { BooksRepository } from './books.repository';
import { CatalogCacheService } from './catalog/catalog-cache.service';
import { AuthorCatalogService } from './catalog/author-catalog.service';
import { StoreCircuitBreakerService } from './resilience/circuit-breaker.service';
import { resolveAndGroupBooks } from './lib/merge/resolveAndGroupBooks';
import {
  enrichPublishers,
  extractPublisherFromText,
  normalizeOfferPrice,
} from './utils/publisher-enrichment.util';
import { type IBookInfo } from '../common/interfaces/api/book.info';

function createMockLogger(): Logger {
  return {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;
}

describe('Progressive Publisher Enrichment & Offer Normalization', () => {
  describe('1. extractPublisherFromText (top ~20 Ukrainian publishers regex fallback)', () => {
    it('extracts "Фоліо" from URL slug "derzhavets-folio-svitova-klasika-item"', () => {
      expect(
        extractPublisherFromText(
          'Державець',
          'https://book-ye.com.ua/catalog/derzhavets-folio-svitova-klasika-item',
        ),
      ).toBe('Фоліо');

      expect(
        extractPublisherFromText(
          'Державець',
          'derzhavets-folio-svitova-klasika-item',
        ),
      ).toBe('Фоліо');
    });

    it('extracts major Ukrainian publishers from titles and URL slugs', () => {
      expect(extractPublisherFromText('Кобзар (А-БА-БА-ГА-ЛА-МА-ГА)', '')).toBe(
        'А-БА-БА-ГА-ЛА-МА-ГА',
      );
      expect(
        extractPublisherFromText('', 'https://book-ye.com.ua/kniga-starylev-1'),
      ).toBe('Видавництво Старого Лева');
      expect(
        extractPublisherFromText(
          'Атомні звички',
          'https://book-ye.com.ua/atomni-zvychky-nashformat',
        ),
      ).toBe('Наш формат');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-vikhola-2026',
        ),
      ).toBe('Віхола');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-bookchef-2026',
        ),
      ).toBe('BookChef');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-kmbooks-2026',
        ),
      ).toBe('КМ-Букс');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-ridna-mova-2026',
        ),
      ).toBe('РМ');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-knigolove-2026',
        ),
      ).toBe('Книголав');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-artbooks-2026',
        ),
      ).toBe('Артбукс');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-laboratory-2026',
        ),
      ).toBe('Лабораторія');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-fabula-2026',
        ),
      ).toBe('Фабула');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-tempora-2026',
        ),
      ).toBe('Темпора');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-komubook-2026',
        ),
      ).toBe('Комубук');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-bohdan-2026',
        ),
      ).toBe('Богдан');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-ranok-2026',
        ),
      ).toBe('Ранок');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-zhorzh-2026',
        ),
      ).toBe('Жорж');
      expect(
        extractPublisherFromText(
          'Дюна (Клуб Сімейного Дозвілля)',
          'https://book-ye.com.ua/duna-123',
        ),
      ).toBe('Клуб Сімейного Дозвілля');
      expect(
        extractPublisherFromText('Дюна (КСД)', 'https://book-ye.com.ua/duna-1'),
      ).toBe('КСД');
      expect(
        extractPublisherFromText(
          'Книга',
          'https://book-ye.com.ua/product-vivat-2026',
        ),
      ).toBe('Віват');
    });

    it('ignores bookstore hostnames and returns null when publisher is unknown or ambiguous', () => {
      // Store hostname vivat.com.ua must NOT label an unrelated publisher as Віват
      expect(
        extractPublisherFromText(
          'Невідома книга',
          'https://vivat.com.ua/product/nevidoma-knyha-999',
        ),
      ).toBeNull();

      // Store hostname vivat.com.ua selling a Folio book must resolve to Фоліо from slug
      expect(
        extractPublisherFromText(
          'Державець',
          'https://vivat.com.ua/product/derzhavets-folio-svitova-klasika-item',
        ),
      ).toBe('Фоліо');

      // Common words / personal names in titles must not cause false positives
      expect(
        extractPublisherFromText(
          'Богдан Хмельницький',
          'https://book-ye.com.ua/khmelnytskyi-1',
        ),
      ).toBeNull();
      expect(
        extractPublisherFromText(
          'Ранок на селі',
          'https://book-ye.com.ua/mornings-1',
        ),
      ).toBeNull();
      expect(extractPublisherFromText('', '')).toBeNull();
    });
  });

  describe('2. ISBN-based Publisher Inheritance (In-Memory & DB Persistence)', () => {
    it('inherits publisher across two stores sharing an ISBN when only Yakaboo provides publisher', () => {
      const offers: IBookInfo[] = [
        {
          title: 'Чому нації занепадають?',
          author: 'Джеймс Робінсон',
          isbn: '978-617-7279-33-3',
          publisher: 'Наш формат',
          price: 420,
          link: 'https://yakaboo.ua/chomu-natsiyi',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Чому нації занепадають?',
          author: 'Джеймс Робінсон',
          isbn: '9786177279333',
          publisher: null,
          price: 380,
          link: 'https://book-ye.com.ua/chomu-natsiyi-item',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      expect(grouped).toHaveLength(1);
      const groupOffers = Object.values(grouped[0])[0].books[1];
      expect(groupOffers).toHaveLength(2);

      // BookYe (380 UAH) sorted first and inherited "Наш формат" from Yakaboo via matching ISBN
      expect(groupOffers[0].store).toBe('BookYe');
      expect(groupOffers[0].publisher).toBe('Наш формат');
      expect(groupOffers[1].store).toBe('Yakaboo');
      expect(groupOffers[1].publisher).toBe('Наш формат');
    });

    it('falls back to extractPublisherFromText when neither scraper nor ISBN provides publisher, and keeps null when unknown', () => {
      const enriched = enrichPublishers([
        {
          title: 'Державець',
          author: "Нікколо Мак'явеллі",
          isbn: null,
          publisher: null,
          price: 250,
          link: 'https://book-ye.com.ua/catalog/derzhavets-folio-svitova-klasika-item',
          store: 'BookYe',
          available: true,
          format: 1,
        },
        {
          title: 'Невідомий самвидав',
          author: 'Автор',
          isbn: null,
          publisher: null,
          price: 190,
          link: 'https://book-ye.com.ua/catalog/indie-item-42',
          store: 'BookYe',
          available: true,
          format: 1,
        },
      ]);

      expect(enriched[0].publisher).toBe('Фоліо');
      expect(enriched[1].publisher).toBeNull();
    });

    it('persists inherited publisher and progressively backfills DB rows sharing the same ISBN in BooksRepository.saveBooks', async () => {
      const prismaMock = {
        store: {
          upsert: jest.fn().mockResolvedValue({ id: 1 }),
        },
        format: {
          upsert: jest.fn().mockResolvedValue({ id: 1 }),
        },
        book: {
          findMany: jest.fn().mockResolvedValue([]),
          upsert: jest
            .fn()
            .mockImplementation((args: { create: { link: string } }) =>
              Promise.resolve({
                id: args.create.link.includes('yakaboo') ? 10 : 11,
                author: 'Джеймс Робінсон',
              }),
            ),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        bookPrice: {
          create: jest.fn().mockResolvedValue({ id: 1 }),
        },
      };

      const repo = new BooksRepository(prismaMock as never, createMockLogger());

      await repo.saveBooks([
        {
          title: 'Чому нації занепадають?',
          author: 'Джеймс Робінсон',
          isbn: '9786177279333',
          publisher: 'Наш формат',
          price: 420,
          link: 'https://yakaboo.ua/chomu-natsiyi',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
        {
          title: 'Чому нації занепадають?',
          author: 'Джеймс Робінсон',
          isbn: '9786177279333',
          publisher: null,
          price: 380,
          link: 'https://ksd.ua/chomu-natsiyi',
          store: 'KSD',
          available: true,
          format: 1,
        },
      ]);

      // KSD row should receive inherited publisher "Наш формат" on upsert
      type UpsertArg = {
        where: { link: string };
        create: { publisher: string | null };
        update: { publisher?: string | null };
      };
      const upsertCalls = prismaMock.book.upsert.mock.calls as Array<
        [UpsertArg]
      >;
      const ksdUpsertCall = upsertCalls.find(
        ([arg]) => arg.where.link === 'https://ksd.ua/chomu-natsiyi',
      );
      expect(ksdUpsertCall).toBeDefined();
      expect(ksdUpsertCall?.[0].create.publisher).toBe('Наш формат');
      expect(ksdUpsertCall?.[0].update.publisher).toBe('Наш формат');

      // Existing DB rows with matching ISBN and publisher: null should be backfilled
      expect(prismaMock.book.updateMany).toHaveBeenCalledWith({
        where: { isbn: '9786177279333', publisher: null },
        data: { publisher: 'Наш формат' },
      });
    });
  });

  describe('3. Price & Stock Normalization and Consistent Offer Sorting', () => {
    it('normalizes 0, negative, NaN, and missing prices to null', () => {
      expect(normalizeOfferPrice(0)).toBeNull();
      expect(normalizeOfferPrice(-120)).toBeNull();
      expect(normalizeOfferPrice(Number.NaN)).toBeNull();
      expect(normalizeOfferPrice(Number.POSITIVE_INFINITY)).toBeNull();
      expect(normalizeOfferPrice(null)).toBeNull();
      expect(normalizeOfferPrice(undefined)).toBeNull();
      expect(normalizeOfferPrice('invalid')).toBeNull();
      expect(normalizeOfferPrice('0')).toBeNull();
      expect(normalizeOfferPrice(260)).toBe(260);
      expect(normalizeOfferPrice('315.50')).toBe(315.5);
    });

    it('normalizes invalid prices to null, sets in_stock/publisher/format, and sorts valid in-stock offers ascending first in resolveAndGroupBooks', () => {
      const offers: IBookInfo[] = [
        {
          title: 'Державець',
          author: "Нікколо Мак'явеллі",
          isbn: '9789660390003',
          publisher: null,
          price: 0,
          link: 'https://store-zero.ua/derzhavets-folio-1',
          store: 'StoreZero',
          available: true,
          format: 1,
        },
        {
          title: 'Державець',
          author: "Нікколо Мак'явеллі",
          isbn: '9789660390003',
          publisher: null,
          price: 180,
          link: 'https://store-oos.ua/derzhavets-2',
          store: 'StoreOOS',
          available: false,
          format: 1,
        },
        {
          title: 'Державець',
          author: "Нікколо Мак'явеллі",
          isbn: '9789660390003',
          publisher: null,
          price: -50,
          link: 'https://store-neg.ua/derzhavets-3',
          store: 'StoreNeg',
          available: false,
          format: 1,
        },
        {
          title: 'Державець',
          author: "Нікколо Мак'явеллі",
          isbn: '9789660390003',
          publisher: null,
          price: 340,
          link: 'https://store-high.ua/derzhavets-4',
          store: 'StoreHigh',
          available: true,
          format: 1,
        },
        {
          title: 'Державець',
          author: "Нікколо Мак'явеллі",
          isbn: '9789660390003',
          publisher: 'Фоліо',
          price: 250,
          link: 'https://yakaboo.ua/derzhavets-5',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
      ];

      const grouped = resolveAndGroupBooks(offers);
      expect(grouped).toHaveLength(1);
      const sorted = Object.values(grouped[0])[0].books[1];

      expect(sorted.map((o) => o.store)).toEqual([
        'Yakaboo',
        'StoreHigh',
        'StoreOOS',
        'StoreZero',
        'StoreNeg',
      ]);

      expect(sorted[0]).toMatchObject({
        store: 'Yakaboo',
        price: 250,
        in_stock: true,
        available: true,
        publisher: 'Фоліо',
        format: 1,
      });
      expect(sorted[1]).toMatchObject({
        store: 'StoreHigh',
        price: 340,
        in_stock: true,
        publisher: 'Фоліо',
        format: 1,
      });
      expect(sorted[2]).toMatchObject({
        store: 'StoreOOS',
        price: 180,
        in_stock: false,
        publisher: 'Фоліо',
        format: 1,
      });
      expect(sorted[3]).toMatchObject({
        store: 'StoreZero',
        price: null,
        in_stock: true,
        publisher: 'Фоліо',
        format: 1,
      });
      expect(sorted[4]).toMatchObject({
        store: 'StoreNeg',
        price: null,
        in_stock: false,
        publisher: 'Фоліо',
        format: 1,
      });
    });

    it('exposes enriched publisher, in_stock, nullable price, format, and clean sorting in BooksService.searchAsUser', async () => {
      const emptySearch = () => jest.fn().mockResolvedValue([]);
      const yakabooSearch = jest.fn().mockResolvedValue([
        {
          title: 'Державець',
          author: "Нікколо Мак'явеллі",
          isbn: '9789660390003',
          publisher: 'Фоліо',
          price: 310,
          link: 'https://yakaboo.ua/derzhavets',
          store: 'Yakaboo',
          available: true,
          format: 1,
        },
      ]);
      const bookYeSearch = jest.fn().mockResolvedValue([
        {
          title: 'Державець',
          author: "Нікколо Мак'явеллі",
          isbn: '9789660390003',
          publisher: null,
          price: 240,
          link: 'https://book-ye.com.ua/derzhavets-item',
          store: 'BookYe',
          available: true,
          format: 1,
        },
        {
          title: 'Державець',
          author: "Нікколо Мак'явеллі",
          isbn: '9789660390003',
          publisher: null,
          price: 0,
          link: 'https://book-ye.com.ua/derzhavets-zero',
          store: 'BookYe',
          available: true,
          format: 1,
        },
        {
          title: 'Державець',
          author: "Нікколо Мак'явеллі",
          isbn: '9789660390003',
          publisher: null,
          price: 199,
          link: 'https://book-ye.com.ua/derzhavets-oos',
          store: 'BookYe',
          available: false,
          format: 1,
        },
      ]);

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

      const booksService = new BooksService(
        {
          search: yakabooSearch,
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
        { search: bookYeSearch } as never,
        { search: emptySearch() } as never,
        { search: emptySearch() } as never,
        { search: emptySearch() } as never,
        createMockLogger(),
        redisMock as never,
        booksRepository as never,
        {
          logSearch: jest.fn().mockResolvedValue(undefined),
          logUnsuccessfulSearch: jest.fn().mockResolvedValue(undefined),
        } as never,
        { logCacheHit: jest.fn().mockResolvedValue(undefined) } as never,
        new StoreCircuitBreakerService(),
        new CatalogCacheService(prismaMock as never, redisMock as never),
        new AuthorCatalogService(prismaMock as never),
      );

      const response = await booksService.searchAsUser('Державець');

      expect(response.results).toHaveLength(1);
      const card = response.results[0];
      expect(card.publisher).toBe('Фоліо');
      expect(card.min_price).toBe(240);
      expect(card.offers).toHaveLength(4);

      expect(card.offers[0]).toMatchObject({
        store_name: 'BookYe',
        price: 240,
        in_stock: true,
        publisher: 'Фоліо',
        format: 1,
      });
      expect(card.offers[1]).toMatchObject({
        store_name: 'Yakaboo',
        price: 310,
        in_stock: true,
        publisher: 'Фоліо',
        format: 1,
      });
      // Out-of-stock offer and price: 0 (normalized to null) appear after valid in-stock offers
      expect(card.offers[2]).toMatchObject({
        store_name: 'BookYe',
        price: 199,
        in_stock: false,
        publisher: 'Фоліо',
        format: 1,
      });
      expect(card.offers[3]).toMatchObject({
        store_name: 'BookYe',
        price: null,
        in_stock: true,
        publisher: 'Фоліо',
        format: 1,
      });
    });
  });
});

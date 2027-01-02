import { Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { of } from 'rxjs';
import { ReadEatService } from './readeat.service';
import { BooksService } from '../../books/books.service';
import { CatalogCacheService } from '../../books/catalog/catalog-cache.service';
import { AuthorCatalogService } from '../../books/catalog/author-catalog.service';
import { StoreCircuitBreakerService } from '../../books/resilience/circuit-breaker.service';
import { resolveAndGroupBooks } from '../../books/lib/merge/resolveAndGroupBooks';
import {
  classifyOfferFormat,
  compareOffersPaperFirst,
  computePaperFirstMinPrice,
} from '../../books/utils/offer-format.util';

function createMockLogger(): Logger {
  return {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;
}

describe('ReadEatService adapter (format classification, publisher extraction & paper-first ranking)', () => {
  it('parses type=6 as paper (495 UAH, publisher "Віхола") and type=4 with plain slug as ebook (325 UAH) without URL downgrade', async () => {
    const mockApiPayload = {
      products: [
        {
          id: 512345,
          name: 'Вага не проблема',
          link: '/product/512345-vaha-ne-problema',
          slug: '512345-vaha-ne-problema',
          author: 'Наталія Самойленко',
          publisher: '  Віхола  ',
          price: 495,
          type: 6,
          stock: { type: 'sklad' },
          apple_id: null,
          google_id: null,
          other_formats: [
            {
              id: 629934,
              format: 'ebook',
              type_id: 4,
              slug: '629934-vaha-ne-problema',
              price: 325,
            },
          ],
        },
        {
          id: 629934,
          name: 'Вага не проблема',
          link: '/product/629934-vaha-ne-problema',
          slug: '629934-vaha-ne-problema',
          author: 'Наталія Самойленко',
          publisher: 'Віхола',
          price: 325,
          type: 4,
          stock: null,
          apple_id: 'ua.readeat.629934',
          google_id: 'com.readeat.629934',
          other_formats: [
            {
              id: 512345,
              format: 'paper',
              type_id: 6,
              slug: '512345-vaha-ne-problema',
              price: 495,
            },
          ],
        },
      ],
    };

    const httpService = {
      get: jest.fn().mockReturnValue(of({ data: mockApiPayload })),
    } as unknown as HttpService;

    const service = new ReadEatService(httpService);
    const offers = await service.search('Вага не проблема');

    // No duplicates emitted even though both items cross-reference each other in other_formats[]
    expect(offers).toHaveLength(2);

    const paperOffer = offers.find((o) => o.price === 495);
    const ebookOffer = offers.find((o) => o.price === 325);

    expect(paperOffer).toBeDefined();
    expect(paperOffer).toMatchObject({
      title: 'Вага не проблема',
      author: 'Наталія Самойленко',
      publisher: 'Віхола',
      price: 495,
      format: 1, // paper
      link: 'https://readeat.com/product/512345-vaha-ne-problema',
      store: 'ReadEat',
      available: true,
    });
    expect(classifyOfferFormat(paperOffer)).toBe('paper');

    expect(ebookOffer).toBeDefined();
    expect(ebookOffer).toMatchObject({
      title: 'Вага не проблема',
      author: 'Наталія Самойленко',
      publisher: 'Віхола',
      price: 325,
      format: 2, // ebook
      link: 'https://readeat.com/product/629934-vaha-ne-problema',
      store: 'ReadEat',
      available: true,
    });
    // Shared classifyOfferFormat() must NOT downgrade adapter 'ebook' back to 'paper' on a plain slug
    expect(classifyOfferFormat(ebookOffer)).toBe('ebook');
  });

  it('classifies audio formats via type/other_formats and emits non-duplicate other_formats inheriting author & publisher', async () => {
    const mockApiPayload = {
      products: [
        {
          id: 700001,
          name: 'Холодний Яр',
          slug: '700001-kholodnyi-yar',
          author: 'Юрій Горліс-Горський',
          publisher: 'Віхола',
          price: 420,
          type_id: 6,
          stock: { type: 'sklad' },
          other_formats: [
            {
              id: 700002,
              format: 'audiobook',
              type_id: 5,
              slug: '700002-kholodnyi-yar',
              price: 290,
            },
            {
              id: 700003,
              format: 'ebook',
              type_id: 4,
              slug: '700003-kholodnyi-yar',
              price: 210,
            },
          ],
        },
      ],
    };

    const httpService = {
      get: jest.fn().mockReturnValue(of({ data: mockApiPayload })),
    } as unknown as HttpService;

    const service = new ReadEatService(httpService);
    const offers = await service.search('Холодний Яр');

    expect(offers).toHaveLength(3);

    const paperOffer = offers.find((o) => o.format === 1);
    const ebookOffer = offers.find((o) => o.format === 2);
    const audioOffer = offers.find((o) => o.format === 3);

    expect(paperOffer).toMatchObject({
      link: 'https://readeat.com/product/700001-kholodnyi-yar',
      price: 420,
      author: 'Юрій Горліс-Горський',
      publisher: 'Віхола',
    });
    expect(ebookOffer).toMatchObject({
      link: 'https://readeat.com/product/700003-kholodnyi-yar',
      price: 210,
      author: 'Юрій Горліс-Горський',
      publisher: 'Віхола',
    });
    expect(audioOffer).toMatchObject({
      link: 'https://readeat.com/product/700002-kholodnyi-yar',
      price: 290,
      author: 'Юрій Горліс-Горський',
      publisher: 'Віхола',
    });
    expect(classifyOfferFormat(audioOffer)).toBe('audio');
  });

  it('ranks the 495 UAH ReadEat paper offer #1 (min_price: 495) while keeping the 325 UAH e-book in the e-book section', async () => {
    const httpService = {
      get: jest.fn().mockReturnValue(
        of({
          data: {
            products: [
              {
                id: 629934,
                name: 'Вага не проблема',
                link: '/product/629934-vaha-ne-problema',
                author: 'Наталія Самойленко',
                publisher: 'Віхола',
                price: 325,
                type: 4,
                apple_id: 'ua.readeat.629934',
                google_id: 'com.readeat.629934',
              },
              {
                id: 512345,
                name: 'Вага не проблема',
                link: '/product/512345-vaha-ne-problema',
                author: 'Наталія Самойленко',
                publisher: 'Віхола',
                price: 495,
                type: 6,
                stock: { type: 'sklad' },
                apple_id: null,
              },
            ],
          },
        }),
      ),
    } as unknown as HttpService;

    const readEatService = new ReadEatService(httpService);
    const parsedOffers = await readEatService.search('Вага не проблема');

    // Verify grouping & paper-first sorting utilities directly
    const grouped = resolveAndGroupBooks(parsedOffers);
    expect(grouped).toHaveLength(1);
    const groupEntry = Object.values(grouped[0])[0];
    expect(groupEntry.books[1]).toHaveLength(1);
    expect(groupEntry.books[1][0].price).toBe(495);
    expect(groupEntry.books[1][0].publisher).toBe('Віхола');
    expect(groupEntry.books[2]).toHaveLength(1);
    expect(groupEntry.books[2][0].price).toBe(325);
    expect(groupEntry.books[2][0].publisher).toBe('Віхола');

    const sortedOffers = [...parsedOffers].sort(compareOffersPaperFirst);
    expect(sortedOffers[0].format).toBe(1);
    expect(sortedOffers[0].price).toBe(495);
    expect(sortedOffers[1].format).toBe(2);
    expect(sortedOffers[1].price).toBe(325);
    expect(computePaperFirstMinPrice(sortedOffers)).toBe(495);

    // Verify end-to-end through BooksService.searchAsUser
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
    const logger = createMockLogger();
    const booksService = new BooksService(
      {
        search: emptySearch(),
        searchByIsbn: emptySearch(),
        searchByAuthor: emptySearch(),
      } as never, // Yakaboo
      { search: emptySearch() } as never, // Nashformat
      { search: emptySearch() } as never, // Apriori
      { search: emptySearch() } as never, // Vivat
      { search: emptySearch() } as never, // Stary Lev
      { search: emptySearch() } as never, // Megogo
      { search: emptySearch() } as never, // Laboratory
      { search: emptySearch() } as never, // KSD
      readEatService, // ReadEat
      { search: emptySearch() } as never, // BookYe
      { search: emptySearch() } as never, // Knygoland
      { search: emptySearch() } as never, // Ridnamova
      { search: emptySearch() } as never, // Arthuss
      logger,
      redisMock as never,
      booksRepository as never,
      {
        logSearch: jest.fn().mockResolvedValue(undefined),
        logUnsuccessfulSearch: jest.fn().mockResolvedValue(undefined),
      } as never,
      { logCache: jest.fn() } as never,
      new StoreCircuitBreakerService(),
      new CatalogCacheService(prismaMock as never, redisMock as never),
      new AuthorCatalogService(prismaMock as never),
    );

    const searchResult = await booksService.searchAsUser('Вага не проблема');
    expect(searchResult.results).toHaveLength(1);

    const card = searchResult.results[0];
    expect(card.min_price).toBe(495);
    expect(card.publisher).toBe('Віхола');
    expect(card.offers).toHaveLength(2);
    expect(card.offers[0]).toMatchObject({
      store_name: 'ReadEat',
      price: 495,
      format: 1,
      publisher: 'Віхола',
      url: 'https://readeat.com/product/512345-vaha-ne-problema',
    });
    expect(card.offers[1]).toMatchObject({
      store_name: 'ReadEat',
      price: 325,
      format: 2,
      publisher: 'Віхола',
      url: 'https://readeat.com/product/629934-vaha-ne-problema',
    });
  });

  it('classifies "Позивний «Хаос»" type=6 (+ єКнига sticker) as paper (590), type=4/ebook as ebook (432), type=14/abook as audio (564), without duplicates, and ranks paper -> ebook -> audio', async () => {
    const mockApiPayload = {
      products: [
        {
          id: 632791,
          name: 'Позивний «Хаос». Уроки лідерства від ексголови Пентагону',
          link: '/product/632791-pozivnii-xaos-uroki-liderstva-vid-eksgolovi-pentagonu',
          slug: '632791-pozivnii-xaos-uroki-liderstva-vid-eksgolovi-pentagonu',
          author: 'Джим Меттіс, Бінґ Вест',
          publisher: 'Наш Формат',
          price: 564,
          type: 14,
          stock: null,
          apple_id: null,
          google_id: null,
          other_formats: [
            {
              product_id: 500111,
              format: 'paper',
              type_id: 6,
              slug: '500111-pozivnii-xaos-uroki-liderstva-vid-eksgolovi-pentagonu',
              price: 590,
            },
            {
              product_id: 632790,
              format: 'ebook',
              type_id: 4,
              slug: '632790-pozivnii-xaos-uroki-liderstva-vid-eksgolovi-pentagonu',
              price: 432,
            },
          ],
        },
        {
          id: 500111,
          name: 'Позивний «Хаос». Уроки лідерства від ексголови Пентагону',
          link: '/product/500111-pozivnii-xaos-uroki-liderstva-vid-eksgolovi-pentagonu',
          slug: '500111-pozivnii-xaos-uroki-liderstva-vid-eksgolovi-pentagonu',
          author: 'Джим Меттіс, Бінґ Вест',
          publisher: 'Наш Формат',
          price: 590,
          type: 6,
          stock: { type: 'sklad' },
          apple_id: null,
          google_id: null,
          // State subsidy sticker "єКнига" has slug "ebook" — must NOT trigger ebook classification!
          stickers: [{ slug: 'ebook', name: 'єКнига' }],
          other_formats: [
            {
              product_id: 632790,
              format: 'ebook',
              type_id: 4,
              slug: '632790-pozivnii-xaos-uroki-liderstva-vid-eksgolovi-pentagonu',
              price: 432,
            },
            {
              product_id: 632791,
              format: 'abook',
              type_id: 14,
              slug: '632791-pozivnii-xaos-uroki-liderstva-vid-eksgolovi-pentagonu',
              price: 564,
            },
          ],
        },
      ],
    };

    const httpService = {
      get: jest.fn().mockReturnValue(of({ data: mockApiPayload })),
    } as unknown as HttpService;

    const readEatService = new ReadEatService(httpService);
    const parsedOffers = await readEatService.search('Позивний «Хаос»');

    // Exactly 3 distinct offers: paper (500111), audio (632791), and ebook (632790 from other_formats) — zero duplicates!
    expect(parsedOffers).toHaveLength(3);

    const paperOffer = parsedOffers.find((o) => o.price === 590);
    const ebookOffer = parsedOffers.find((o) => o.price === 432);
    const audioOffer = parsedOffers.find((o) => o.price === 564);

    expect(paperOffer).toMatchObject({
      price: 590,
      format: 1,
      publisher: 'Наш Формат',
      link: 'https://readeat.com/product/500111-pozivnii-xaos-uroki-liderstva-vid-eksgolovi-pentagonu',
    });
    expect(classifyOfferFormat(paperOffer)).toBe('paper');

    expect(ebookOffer).toMatchObject({
      price: 432,
      format: 2,
      publisher: 'Наш Формат',
      link: 'https://readeat.com/product/632790-pozivnii-xaos-uroki-liderstva-vid-eksgolovi-pentagonu',
    });
    expect(classifyOfferFormat(ebookOffer)).toBe('ebook');

    expect(audioOffer).toMatchObject({
      price: 564,
      format: 3,
      publisher: 'Наш Формат',
      link: 'https://readeat.com/product/632791-pozivnii-xaos-uroki-liderstva-vid-eksgolovi-pentagonu',
    });
    // Shared classifyOfferFormat() preserves adapter 'audio' on plain slug with no audio keyword
    expect(classifyOfferFormat(audioOffer)).toBe('audio');

    // Verify end-to-end assembled search result ranking: paper (590) #1 -> ebook (432) #2 -> audio (564) #3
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
    const booksService = new BooksService(
      {
        search: emptySearch(),
        searchByIsbn: emptySearch(),
        searchByAuthor: emptySearch(),
      } as never,
      { search: emptySearch() } as never,
      { search: emptySearch() } as never,
      { search: emptySearch() } as never,
      { search: emptySearch() } as never,
      { search: emptySearch() } as never,
      { search: emptySearch() } as never,
      { search: emptySearch() } as never,
      readEatService,
      { search: emptySearch() } as never,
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
      { logCache: jest.fn() } as never,
      new StoreCircuitBreakerService(),
      new CatalogCacheService(prismaMock as never, redisMock as never),
      new AuthorCatalogService(prismaMock as never),
    );

    const searchResult = await booksService.searchAsUser('Позивний «Хаос»');
    expect(searchResult.results).toHaveLength(1);

    const card = searchResult.results[0];
    expect(card.min_price).toBe(590);
    expect(card.publisher).toBe('Наш Формат');
    expect(card.offers).toHaveLength(3);
    expect(card.offers[0]).toMatchObject({
      store_name: 'ReadEat',
      price: 590,
      format: 1,
      publisher: 'Наш Формат',
    });
    expect(card.offers[1]).toMatchObject({
      store_name: 'ReadEat',
      price: 432,
      format: 2,
      publisher: 'Наш Формат',
    });
    expect(card.offers[2]).toMatchObject({
      store_name: 'ReadEat',
      price: 564,
      format: 3,
      publisher: 'Наш Формат',
    });
  });

  it('returns an empty array safely when ReadEat returns missing products', async () => {
    const httpService = {
      get: jest.fn().mockReturnValue(of({ data: {} })),
    } as unknown as HttpService;

    const service = new ReadEatService(httpService);
    expect(await service.search('невідома книга')).toEqual([]);
  });
});

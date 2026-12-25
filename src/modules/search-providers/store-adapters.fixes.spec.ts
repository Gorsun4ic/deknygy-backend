import { of, throwError } from 'rxjs';
import { AxiosError, AxiosHeaders } from 'axios';
import { HttpService } from '@nestjs/axios';
import { VivatApiService } from './vivat/vivat-api.service';
import { KSDService } from './ksd/ksd.service';
import { BookYeApiService } from './book-ye/book-ye.api.service';
import { KnygolandApiService } from './knygoland/knygoland.api.service';
import { StaryLevApiService } from './stary-lev/stary-lev-api.service';
import { RidnamovaApiService } from './ridnamova/ridnamova.api.service';
import {
  clearNextJsBuildIdCache,
  extractNextJsBuildIdFromHtml,
} from '../common/http/nextjs-build-id.helper';
import {
  buildStoreSearchUrl,
  extractUrlSlug,
} from '../common/http/store-url.helper';

function makeAxios404Error(url: string): AxiosError {
  return new AxiosError(
    'Request failed with status code 404',
    'ERR_BAD_REQUEST',
    { url, headers: new AxiosHeaders() },
    {},
    {
      status: 404,
      statusText: 'Not Found',
      headers: {},
      config: { url, headers: new AxiosHeaders() },
      data: {},
    },
  );
}

describe('Store adapter fixes', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    clearNextJsBuildIdCache();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
    clearNextJsBuildIdCache();
  });

  describe('URL & Next.js buildId helpers', () => {
    it('strips query parameters when extracting Vivat product slugs', () => {
      expect(
        extractUrlSlug(
          'https://vivat.com.ua/product/kobzar-ksd/?s=%D0%BA%D0%BE%D0%B1%D0%B7%D0%B0%D1%80',
          '/product/',
        ),
      ).toBe('kobzar-ksd');

      expect(
        extractUrlSlug(
          'https://vivat.com.ua/category/poetry/?s=test',
          '/product/',
        ),
      ).toBeNull();
    });

    it('merges default params without duplicating existing keys and always overrides query', () => {
      const url = buildStoreSearchUrl(
        'https://api.multisearch.io/?id=12340&key=existing-key&query=old',
        { id: '99999', key: 'ignored-key', lang: 'uk' },
        { query: 'Кобзар' },
      );

      const parsed = new URL(url);
      expect(parsed.searchParams.get('id')).toBe('12340');
      expect(parsed.searchParams.get('key')).toBe('existing-key');
      expect(parsed.searchParams.get('lang')).toBe('uk');
      expect(parsed.searchParams.get('query')).toBe('Кобзар');
    });

    it('extracts Next.js buildId from __NEXT_DATA__ HTML script', () => {
      const html =
        '<html><body><script id="__NEXT_DATA__" type="application/json">{"props":{},"buildId":"OT62oi7yWiB4MSIKU0AF3"}</script></body></html>';
      expect(extractNextJsBuildIdFromHtml(html)).toBe('OT62oi7yWiB4MSIKU0AF3');
    });
  });

  describe('RidnamovaApiService', () => {
    it('returns [] when products field is undefined on zero-match response', async () => {
      const httpService = {
        get: jest.fn().mockReturnValue(of({ data: { total: 0 } })),
      } as unknown as HttpService;

      const service = new RidnamovaApiService(httpService);
      const result = await service.search('9786176791454');

      expect(result).toEqual([]);
    });
  });

  describe('KSDService', () => {
    it('passes KSD_API_KEY and lang=uk and returns [] safely when items missing', async () => {
      process.env.KSD_API_KEY = 'test-ksd-key';
      const getMock = jest.fn<unknown, [string]>().mockReturnValue(
        of({
          data: {
            query: 'Кобзар',
            total: 1,
            results: {
              items: [
                {
                  name: 'Кобзар',
                  url: 'https://ksd.ua/book/kobzar',
                  price: 350,
                  is_presence: true,
                },
              ],
            },
          },
        }),
      );
      const service = new KSDService({
        get: getMock,
      } as unknown as HttpService);

      const results = await service.search('Кобзар');
      expect(results).toHaveLength(1);
      expect(results[0].title).toBe('Кобзар');
      expect(results[0].price).toBe(350);

      const calledUrl = new URL(String(getMock.mock.calls[0]?.[0]));
      expect(calledUrl.searchParams.get('key')).toBe('test-ksd-key');
      expect(calledUrl.searchParams.get('lang')).toBe('uk');
      expect(calledUrl.searchParams.get('query')).toBe('Кобзар');

      getMock.mockReturnValueOnce(of({ data: { results: {} } }));
      expect(await service.search('nonexistent')).toEqual([]);
    });
  });

  describe('BookYeApiService', () => {
    it('passes BOOK_YE_API_KEY and guards missing item_groups', async () => {
      process.env.BOOK_YE_API_KEY = 'test-bookye-key';
      const getMock = jest.fn<unknown, [string]>().mockReturnValue(
        of({
          data: {
            results: {
              item_groups: [
                {
                  items: [
                    {
                      name: 'Кобзар',
                      url: 'https://book-ye.com.ua/kobzar',
                      price: '420',
                      brand: 'А-БА-БА-ГА-ЛА-МА-ГА',
                      is_presence: true,
                    },
                  ],
                },
              ],
            },
          },
        }),
      );
      const service = new BookYeApiService({
        get: getMock,
      } as unknown as HttpService);

      const results = await service.search('Кобзар');
      expect(results).toHaveLength(1);
      expect(results[0].title).toBe('Кобзар');

      const calledUrl = new URL(String(getMock.mock.calls[0]?.[0]));
      expect(calledUrl.searchParams.get('key')).toBe('test-bookye-key');
      expect(calledUrl.searchParams.get('query')).toBe('Кобзар');

      getMock.mockReturnValueOnce(of({ data: { results: {} } }));
      expect(await service.search('nonexistent')).toEqual([]);
    });
  });

  describe('KnygolandApiService', () => {
    it('passes KNYGOLAND_API_KEY and supports both flat and grouped Multisearch results', async () => {
      process.env.KNYGOLAND_API_KEY = 'test-knygoland-key';
      const getMock = jest.fn<unknown, [string]>().mockReturnValue(
        of({
          data: {
            results: {
              items: [
                {
                  category: { name: 'Поезія' },
                  items: [
                    {
                      name: 'Кобзар',
                      url: 'https://knigoland.com.ua/kobzar',
                      price: '299',
                      oldprice: '',
                      brand: 'Книголенд',
                      is_presence: true,
                    },
                  ],
                },
              ],
            },
          },
        }),
      );
      const service = new KnygolandApiService({
        get: getMock,
      } as unknown as HttpService);

      const results = await service.search('Кобзар');
      expect(results).toHaveLength(1);
      expect(results[0].title).toBe('Кобзар');
      expect(results[0].price).toBe(299);

      const calledUrl = new URL(String(getMock.mock.calls[0]?.[0]));
      expect(calledUrl.searchParams.get('key')).toBe('test-knygoland-key');
      expect(calledUrl.searchParams.get('query')).toBe('Кобзар');
    });
  });

  describe('VivatApiService', () => {
    it('strips ?s= from product URLs, resolves dynamic buildId, and refreshes on 404', async () => {
      process.env.VIVAT_API_KEY = 'test-vivat-key';

      let htmlFetches = 0;
      const getMock = jest.fn((url: string) => {
        if (url.startsWith('https://api.multisearch.io')) {
          return of({
            data: {
              query: 'Кобзар',
              total: 2,
              results: {
                item_groups: [
                  {
                    items: [
                      {
                        id: '73824',
                        name: 'Кобзар',
                        url: 'https://vivat.com.ua/product/kobzar-ksd/?s=кобзар',
                        is_presence: true,
                      },
                      {
                        id: '65038',
                        name: 'Кобзар 2000',
                        url: 'https://vivat.com.ua/product/kobzar-2000/?s=кобзар',
                        is_presence: true,
                      },
                    ],
                  },
                ],
              },
            },
          });
        }

        if (url.startsWith('https://vivat.com.ua/product/')) {
          htmlFetches += 1;
          const buildId = htmlFetches === 1 ? 'STALE_BUILD_1' : 'FRESH_BUILD_2';
          return of({
            data: `<script id="__NEXT_DATA__" type="application/json">{"buildId":"${buildId}"}</script>`,
          });
        }

        if (url.includes('/_next/data/STALE_BUILD_1/')) {
          return throwError(() => makeAxios404Error(url));
        }

        if (
          url.includes('/_next/data/FRESH_BUILD_2/uk/product/kobzar-ksd.json')
        ) {
          return of({
            data: {
              pageProps: {
                product: {
                  price: { priceRebate: 450 },
                  allCharacteristics: [
                    {
                      code: 'author_code_entityelement',
                      value: [{ text: 'Тарас Шевченко' }],
                    },
                    {
                      code: 'ean_isbn',
                      value: [{ text: '978-617-12-0000-1' }],
                    },
                  ],
                  bookType: { currentItem: { bookType: 'paper' } },
                },
              },
            },
          });
        }

        return throwError(() => makeAxios404Error(url));
      });

      const service = new VivatApiService({
        get: getMock,
      } as unknown as HttpService);

      const results = await service.search('Кобзар');
      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({
        title: 'Кобзар',
        author: 'Тарас Шевченко',
        price: 450,
        isbn: '9786171200001',
      });
      expect(results[1]).toMatchObject({
        title: 'Кобзар 2000',
        price: 0,
      });
      expect(htmlFetches).toBe(2);

      const searchCallUrl = new URL(getMock.mock.calls[0][0]);
      expect(searchCallUrl.searchParams.get('key')).toBe('test-vivat-key');
    });
  });

  describe('StaryLevApiService', () => {
    it('resolves dynamic Next.js buildId, handles missing author safely, and ignores single-item detail failures', async () => {
      const getMock = jest.fn((url: string) => {
        if (url.includes('/api/v1.1/global-search')) {
          return of({
            data: {
              data: [
                { slug: 'dytyachyy-kobzar' },
                { slug: 'missing-book-slug' },
              ],
            },
          });
        }

        if (url === 'https://starylev.com.ua/dytyachyy-kobzar') {
          return of({
            data: '<script id="__NEXT_DATA__" type="application/json">{"buildId":"SL_LIVE_BUILD_99"}</script>',
          });
        }

        if (
          url.includes(
            'https://starylev.com.ua/_next/data/SL_LIVE_BUILD_99/dytyachyy-kobzar.json',
          )
        ) {
          return of({
            data: {
              pageProps: {
                resource: {
                  name: 'Дитячий Кобзар',
                  author: [{ name: 'Тарас Шевченко' }],
                  price: 380,
                  slug: 'dytyachyy-kobzar',
                  qty: 5,
                  type: 'book',
                  isbn: '978-617-679-000-0',
                },
              },
            },
          });
        }

        return throwError(() => makeAxios404Error(url));
      });

      const service = new StaryLevApiService({
        get: getMock,
      } as unknown as HttpService);

      const results = await service.search('Кобзар');
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        title: 'Дитячий Кобзар',
        author: 'Тарас Шевченко',
        price: 380,
        available: true,
        link: 'https://starylev.com.ua/dytyachyy-kobzar',
      });
    });
  });
});

import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import {
  API_KEY,
  API_LIMIT,
  API_PARAMS,
  API_URL,
  BASE_URL,
} from './constants/api.params';
import { firstValueFrom } from 'rxjs';
import {
  VivatBookDto,
  VivatDetailedBookDto,
  VivatResponseDto,
  VivatDetailedResponseDto,
} from './dto/response.dto';
import { IBookInfo } from '../../common/interfaces/api/book.info';
import { formatVivatResponse } from './lib/formatApiResponse';
import { AxiosError } from 'axios';
import {
  buildStoreSearchUrl,
  extractUrlSlug,
} from '../../common/http/store-url.helper';
import {
  getNextJsBuildId,
  invalidateNextJsBuildId,
} from '../../common/http/nextjs-build-id.helper';

type DetailFetchOutcome =
  | { status: 'ok'; detail: VivatDetailedBookDto }
  | { status: 'not_found' }
  | { status: 'error' };

@Injectable()
export class VivatApiService {
  private readonly logger = new Logger(VivatApiService.name);

  constructor(private readonly httpService: HttpService) {}

  private async fetchBookDetail(
    buildId: string,
    code: string,
    headers: Record<string, string>,
  ): Promise<DetailFetchOutcome> {
    const encodedCode = encodeURIComponent(code);
    const detailUrl = `${BASE_URL}/_next/data/${buildId}/uk/product/${encodedCode}.json?code=${encodedCode}`;

    try {
      const response = await firstValueFrom(
        this.httpService.get(detailUrl, { headers }),
      );
      const detailedResponse = VivatDetailedResponseDto.fromPlain(
        response.data,
      );
      const product = detailedResponse?.pageProps?.product;
      if (!product) {
        return { status: 'error' };
      }
      return {
        status: 'ok',
        detail: VivatDetailedBookDto.fromPlain(product),
      };
    } catch (error: unknown) {
      const status =
        error instanceof AxiosError ? error.response?.status : undefined;
      if (status === 404) {
        return { status: 'not_found' };
      }
      const message =
        error instanceof Error
          ? error.message
          : String(status ?? 'unknown error');
      this.logger.warn(
        `Failed to fetch Vivat product detail for "${code}": ${message}`,
      );
      return { status: 'error' };
    }
  }

  async search(query: string): Promise<IBookInfo[]> {
    try {
      const headers = {
        Accept: 'application/json',
      };

      const searchUrl = buildStoreSearchUrl(
        API_URL,
        {
          ...API_PARAMS,
          key: process.env.VIVAT_API_KEY || API_KEY,
        },
        { query },
      );

      const response = await firstValueFrom(
        this.httpService.get(searchUrl, { headers }),
      );

      const apiResponse = VivatResponseDto.fromPlainArray([response.data]);
      const books = apiResponse[0]?.results;

      if (!books?.item_groups || books.item_groups.length === 0) {
        return [];
      }

      const allBooks = books.item_groups.flatMap((group) =>
        Array.isArray(group?.items) ? group.items : [],
      );

      const bookEntries: Array<{ book: VivatBookDto; code: string }> = [];
      const seenCodes = new Set<string>();

      for (const book of allBooks) {
        const code = extractUrlSlug(book?.url, '/product/');
        if (!code || seenCodes.has(code)) {
          continue;
        }
        seenCodes.add(code);
        bookEntries.push({ book, code });
        if (bookEntries.length >= API_LIMIT) {
          break;
        }
      }

      if (bookEntries.length === 0) {
        return [];
      }

      const probePath = `/product/${encodeURIComponent(bookEntries[0].code)}/`;
      const buildId = await getNextJsBuildId(this.httpService, BASE_URL, {
        probePath,
      });

      const outcomes = await Promise.all(
        bookEntries.map((entry) =>
          this.fetchBookDetail(buildId, entry.code, headers),
        ),
      );

      const notFoundIndices = outcomes
        .map((outcome, index) => (outcome.status === 'not_found' ? index : -1))
        .filter((index) => index >= 0);

      if (notFoundIndices.length > 0) {
        invalidateNextJsBuildId(BASE_URL);
        try {
          const refreshedBuildId = await getNextJsBuildId(
            this.httpService,
            BASE_URL,
            { forceRefresh: true, probePath },
          );
          if (refreshedBuildId !== buildId) {
            const retried = await Promise.all(
              notFoundIndices.map((index) =>
                this.fetchBookDetail(
                  refreshedBuildId,
                  bookEntries[index].code,
                  headers,
                ),
              ),
            );
            notFoundIndices.forEach((origIndex, retryIdx) => {
              outcomes[origIndex] = retried[retryIdx];
            });
          }
        } catch (refreshError: unknown) {
          const message =
            refreshError instanceof Error
              ? refreshError.message
              : 'unknown error';
          this.logger.warn(
            `Failed to refresh Vivat Next.js buildId: ${message}`,
          );
        }
      }

      const alignedBooks = VivatBookDto.fromPlainArray(
        bookEntries.map((entry) => entry.book),
      );
      const alignedDetails = outcomes.map((outcome) =>
        outcome.status === 'ok' ? outcome.detail : undefined,
      );

      return formatVivatResponse(alignedBooks, alignedDetails);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error('Vivat API Error:', message);

      if (error instanceof AxiosError) {
        throw new HttpException(
          `Failed to search in Vivat API: ${error.message}`,
          error.response?.status || HttpStatus.INTERNAL_SERVER_ERROR,
        );
      }
      throw new HttpException(
        'An unexpected error occurred',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }
}

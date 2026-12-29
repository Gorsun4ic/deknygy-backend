import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import {
  API_LIMIT,
  API_URL,
  BASE_URL,
  DEFAULT_API_URL,
} from './constants/api.params';
import { firstValueFrom, map } from 'rxjs';
import {
  StaryLevResourceDto,
  StaryLevResponseDto,
  StaryLevSpecificResponseDto,
} from './dto/response.dto';
import { AxiosError } from 'axios';
import { IStaryLevResponse } from './interfaces/response';
import { formatStaryLevResponse } from './lib/formatApiResponse';
import { buildStoreSearchUrl } from '../../common/http/store-url.helper';
import {
  getNextJsBuildId,
  invalidateNextJsBuildId,
} from '../../common/http/nextjs-build-id.helper';

type StaryLevDetailOutcome =
  | { status: 'ok'; resource: StaryLevResourceDto }
  | { status: 'not_found' }
  | { status: 'error' };

@Injectable()
export class StaryLevApiService {
  private readonly logger = new Logger(StaryLevApiService.name);

  constructor(private readonly httpService: HttpService) {}

  private async fetchGlobalSearch(
    query: string,
    headers: Record<string, string>,
  ): Promise<IStaryLevResponse['data']> {
    const primaryUrl = buildStoreSearchUrl(API_URL, {}, { q: query });
    try {
      return await firstValueFrom(
        this.httpService
          .get<IStaryLevResponse>(primaryUrl, { headers })
          .pipe(map((res) => res.data?.data)),
      );
    } catch (error: unknown) {
      const isLegacyHost =
        primaryUrl.includes('://api.starylev.com.ua/') &&
        DEFAULT_API_URL !== API_URL;
      if (!isLegacyHost) {
        throw error;
      }
      const message = error instanceof Error ? error.message : 'error';
      this.logger.warn(
        `Legacy Stary Lev API host failed (${message}); falling back to ${DEFAULT_API_URL}`,
      );
      const fallbackUrl = buildStoreSearchUrl(
        DEFAULT_API_URL,
        {},
        { q: query },
      );
      return firstValueFrom(
        this.httpService
          .get<IStaryLevResponse>(fallbackUrl, { headers })
          .pipe(map((res) => res.data?.data)),
      );
    }
  }

  private async fetchBookDetail(
    buildId: string,
    slug: string,
    headers: Record<string, string>,
  ): Promise<StaryLevDetailOutcome> {
    const encodedSlug = encodeURIComponent(slug);
    const detailUrl = `${BASE_URL}/_next/data/${buildId}/${encodedSlug}.json?params=${encodedSlug}`;

    try {
      const response = await firstValueFrom(
        this.httpService.get<StaryLevSpecificResponseDto>(detailUrl, {
          headers,
        }),
      );
      const resource = response.data?.pageProps?.resource;
      if (!resource) {
        return { status: 'error' };
      }
      return { status: 'ok', resource };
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
        `Failed to fetch Stary Lev book detail for "${slug}": ${message}`,
      );
      return { status: 'error' };
    }
  }

  async search(query: string) {
    try {
      const headers = {
        Accept: 'application/json',
      };

      const response = await this.fetchGlobalSearch(query, headers);
      if (!Array.isArray(response) || response.length === 0) {
        return [];
      }

      const apiResponse = StaryLevResponseDto.fromPlainArray(response);
      const bookSlugs = Array.from(
        new Set(
          apiResponse
            .map((book) =>
              typeof book?.link === 'string' ? book.link.trim() : '',
            )
            .filter(
              (slug) =>
                slug.length > 0 &&
                !slug.includes('/') &&
                slug !== '.' &&
                slug !== '..',
            ),
        ),
      ).slice(0, API_LIMIT);

      if (bookSlugs.length === 0) {
        return [];
      }

      const probePath = `/${encodeURIComponent(bookSlugs[0])}`;
      const buildId = await getNextJsBuildId(this.httpService, BASE_URL, {
        probePath,
      });

      const outcomes = await Promise.all(
        bookSlugs.map((slug) => this.fetchBookDetail(buildId, slug, headers)),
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
                  bookSlugs[index],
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
            `Failed to refresh Stary Lev Next.js buildId: ${message}`,
          );
        }
      }

      const detailedResponse = outcomes
        .filter(
          (
            outcome,
          ): outcome is { status: 'ok'; resource: StaryLevResourceDto } =>
            outcome.status === 'ok',
        )
        .map((outcome) => outcome.resource);

      return formatStaryLevResponse(detailedResponse);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error('Stary Lev API Error:', message);

      if (error instanceof AxiosError) {
        throw new HttpException(
          `Failed to search in Stary Lev API: ${error.message}`,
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

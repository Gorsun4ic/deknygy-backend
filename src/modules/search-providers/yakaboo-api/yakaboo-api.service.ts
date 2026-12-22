import { Injectable } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import {
  API_URL,
  API_FUZZINESS,
  API_MIN_MATCH,
  API_SIZE,
} from './constants/api.params';
import {
  createYakabooAuthorSearchPayload,
  createYakabooIsbnSearchPayload,
  createYakabooSearchPayload,
} from './yakaboo-api.factory';
import { YakabooResponseDto } from './dto/reponse.dto';
import { IYakabooResponse } from './interfaces/format.types';
import { mapYakabooResponseToBookInfo } from './lib/formatApiResponse';
import { firstValueFrom, map } from 'rxjs';
import { IBookInfo } from '../../common/interfaces/api/book.info';
import { AxiosError } from 'axios';

@Injectable()
export class YakabooApiService {
  constructor(private readonly httpService: HttpService) {}

  async search(query: string): Promise<IBookInfo[]> {
    const payload = createYakabooSearchPayload(
      query,
      API_FUZZINESS,
      API_MIN_MATCH,
      API_SIZE,
    );

    try {
      const response = await firstValueFrom(
        this.httpService
          .post<IYakabooResponse>(API_URL, payload, {
            headers: {
              'Content-Type': 'application/json',
            },
          })
          .pipe(map((res) => res.data)),
      );

      const yakabooResponse = YakabooResponseDto.fromPlain(response);

      return mapYakabooResponseToBookInfo(yakabooResponse.hits.hits);
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        const status = error.response?.status;
        const wrapped = new Error(
          `Failed to search in Yakaboo API: ${error.message} - Status: ${status ?? 'unknown'}`,
        ) as Error & { status?: number };
        wrapped.status = status;
        throw wrapped;
      }

      const errorMessage =
        error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to search in Yakaboo API: ${errorMessage}`);
    }
  }

  async searchByAuthor(authorName: string): Promise<IBookInfo[]> {
    const clearAuthorName = authorName.replace(/"/g, '');
    const payload = createYakabooAuthorSearchPayload(
      clearAuthorName,
      API_FUZZINESS,
      API_MIN_MATCH,
    );

    try {
      const response = await firstValueFrom(
        this.httpService
          .post<IYakabooResponse>(API_URL, payload, {
            headers: {
              'Content-Type': 'application/json',
            },
          })
          .pipe(map((res) => res.data)),
      );
      const yakabooResponse = YakabooResponseDto.fromPlain(response);
      return mapYakabooResponseToBookInfo(yakabooResponse.hits.hits);
    } catch (error: unknown) {
      const status =
        error instanceof AxiosError ? error.response?.status : undefined;
      const wrapped = new Error(
        `Failed to search author in Yakaboo API: ${error instanceof Error ? error.message : String(error)}${status ? ` - Status: ${status}` : ''}`,
      ) as Error & { status?: number };
      wrapped.status = status;
      throw wrapped;
    }
  }

  async searchByIsbn(isbn: string): Promise<IBookInfo[]> {
    const payload = createYakabooIsbnSearchPayload(
      isbn,
      API_FUZZINESS,
      API_MIN_MATCH,
    );
    try {
      const response = await firstValueFrom(
        this.httpService
          .post<IYakabooResponse>(API_URL, payload, {
            headers: {
              'Content-Type': 'application/json',
            },
          })
          .pipe(map((res) => res.data)),
      );
      const yakabooResponse = YakabooResponseDto.fromPlain(response);
      return mapYakabooResponseToBookInfo(yakabooResponse.hits.hits);
    } catch (error: unknown) {
      const status =
        error instanceof AxiosError ? error.response?.status : undefined;
      const wrapped = new Error(
        `Failed to search ISBN in Yakaboo API: ${error instanceof Error ? error.message : String(error)}${status ? ` - Status: ${status}` : ''}`,
      ) as Error & { status?: number };
      wrapped.status = status;
      throw wrapped;
    }
  }
}

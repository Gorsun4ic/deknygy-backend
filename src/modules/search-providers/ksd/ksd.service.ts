import { Injectable } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { KSDResponseDto } from './dto/response.dto';
import {
  API_URL,
  API_KEY,
  API_LIMIT,
  API_OFFSET,
  API_CATEGORIES,
  API_LANGUAGES,
  API_FIELDS,
} from './constants/api.params';
import { IBookInfo } from '../../common/interfaces/api/book.info';
import { firstValueFrom, map } from 'rxjs';
import { formatKSDResponse } from './lib/formatApiResponse';
import { buildStoreSearchUrl } from '../../common/http/store-url.helper';

@Injectable()
export class KSDService {
  constructor(private readonly httpService: HttpService) {}

  async search(query: string): Promise<IBookInfo[]> {
    const requestUrl = buildStoreSearchUrl(
      API_URL,
      {
        key: process.env.KSD_API_KEY || API_KEY,
        limit: API_LIMIT,
        offset: API_OFFSET,
        categories: API_CATEGORIES,
        lang: API_LANGUAGES,
        fields: API_FIELDS,
      },
      { query },
    );

    const response = await firstValueFrom(
      this.httpService
        .get<KSDResponseDto>(requestUrl)
        .pipe(map((res) => res.data)),
    );
    const items = response?.results?.items;
    if (!Array.isArray(items) || items.length === 0) {
      return [];
    }
    const apiResponse = KSDResponseDto.arrayToInstance(items);
    return formatKSDResponse(apiResponse);
  }
}

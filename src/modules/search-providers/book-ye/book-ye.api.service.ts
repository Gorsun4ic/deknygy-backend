import { Injectable } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { BookYeResponseDto } from './dto/reponse.dto';
import { API_KEY, API_SIZE, API_UID, API_URL } from './constants/api.params';
import { firstValueFrom, map } from 'rxjs';
import { IBookInfo } from '../../common/interfaces/api/book.info';
import { formatBookYeResponse } from './lib/formatApiResponse';
import { buildStoreSearchUrl } from '../../common/http/store-url.helper';

@Injectable()
export class BookYeApiService {
  constructor(private readonly httpService: HttpService) {}

  async search(query: string): Promise<IBookInfo[]> {
    const requestUrl = buildStoreSearchUrl(
      API_URL,
      {
        key: process.env.BOOK_YE_API_KEY || API_KEY,
        s: API_SIZE,
        uid: process.env.BOOK_YE_API_UID || API_UID,
      },
      { query },
    );

    const response = await firstValueFrom(
      this.httpService
        .get<BookYeResponseDto>(requestUrl)
        .pipe(map((res) => res.data)),
    );
    const groups = response?.results?.item_groups;
    if (!Array.isArray(groups) || groups.length === 0) {
      return [];
    }
    const items = groups.flatMap((group) =>
      Array.isArray(group?.items) ? group.items : [],
    );
    if (items.length === 0) {
      return [];
    }
    const apiResponse = BookYeResponseDto.arrayToInstance(items);
    return formatBookYeResponse(apiResponse);
  }
}

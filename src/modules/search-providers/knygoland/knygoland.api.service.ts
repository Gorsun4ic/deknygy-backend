import { Injectable } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { KnygolandBookDto, KnygolandResponseDto } from './dto/response.dto';
import {
  API_KEY,
  API_LANG,
  API_OFFSET,
  API_CATEGORIES,
  API_FIELDS,
  API_FILTERS,
  API_URL,
  API_LIMIT,
} from './constants/api.params';
import { firstValueFrom, map } from 'rxjs';
import { IBookInfo } from '../../common/interfaces/api/book.info';
import { formatKnygolandResponse } from './lib/formatApiResponse';
import {
  buildStoreSearchUrl,
  safeDecodeParam,
} from '../../common/http/store-url.helper';

interface GroupedKnygolandEntry {
  items: KnygolandBookDto[];
}

interface KnygolandRawResults {
  item_groups?: Array<{ items?: KnygolandBookDto[] }>;
  items?: Array<KnygolandBookDto | GroupedKnygolandEntry>;
}

function isGroupedEntry(
  entry: KnygolandBookDto | GroupedKnygolandEntry,
): entry is GroupedKnygolandEntry {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'items' in entry &&
    Array.isArray(entry.items)
  );
}

function extractKnygolandItems(
  results: KnygolandRawResults | undefined | null,
): KnygolandBookDto[] {
  if (!results || typeof results !== 'object') {
    return [];
  }

  if (Array.isArray(results.item_groups)) {
    return results.item_groups.flatMap((group) =>
      Array.isArray(group?.items) ? group.items : [],
    );
  }

  if (Array.isArray(results.items)) {
    const flattened: KnygolandBookDto[] = [];
    for (const entry of results.items) {
      if (isGroupedEntry(entry)) {
        flattened.push(...entry.items);
      } else if (entry && typeof entry === 'object' && !('items' in entry)) {
        flattened.push(entry);
      }
    }
    return flattened;
  }

  return [];
}

@Injectable()
export class KnygolandApiService {
  constructor(private readonly httpService: HttpService) {}

  async search(query: string): Promise<IBookInfo[]> {
    const isAutocompleteEndpoint = API_URL.includes('autocomplete=');
    const defaultParams = isAutocompleteEndpoint
      ? {
          key: process.env.KNYGOLAND_API_KEY || API_KEY,
          limit: API_LIMIT,
          lang: API_LANG,
        }
      : {
          key: process.env.KNYGOLAND_API_KEY || API_KEY,
          categories: API_CATEGORIES,
          filters: safeDecodeParam(String(API_FILTERS)),
          fields: API_FIELDS,
          limit: API_LIMIT,
          offset: API_OFFSET,
          lang: API_LANG,
        };

    const requestUrl = buildStoreSearchUrl(API_URL, defaultParams, { query });

    const response = await firstValueFrom(
      this.httpService
        .get<KnygolandResponseDto>(requestUrl)
        .pipe(map((res) => res.data)),
    );
    const items = extractKnygolandItems(response?.results);
    if (items.length === 0) {
      return [];
    }
    const apiResponse = KnygolandResponseDto.arrayToInstance(items);
    return formatKnygolandResponse(apiResponse);
  }
}

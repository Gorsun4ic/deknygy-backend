import { Injectable } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { RidnamovaResponseDto } from './dto/ridnamova.dto';
import { API_URL } from './constants/api.params';
import { firstValueFrom } from 'rxjs';
import { IBookInfo } from '../../common/interfaces/api/book.info';
import { formatRidnamovaResponse } from './lib/formatApiResponse';

@Injectable()
export class RidnamovaApiService {
  constructor(private readonly httpService: HttpService) {}

  async search(query: string): Promise<IBookInfo[]> {
    const response = await firstValueFrom(
      this.httpService.get<RidnamovaResponseDto>(API_URL, {
        params: { filter_name: query },
      }),
    );
    const products = response.data?.products;
    if (!Array.isArray(products) || products.length === 0) {
      return [];
    }
    const apiResponse = RidnamovaResponseDto.arrayToInstance(products);
    return formatRidnamovaResponse(apiResponse);
  }
}

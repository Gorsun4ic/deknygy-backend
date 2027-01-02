import { Controller, Get, Query, UseInterceptors } from '@nestjs/common';
import { BooksService } from './books.service';
import { UserSyncInterceptor } from '../common/interceptors/usersync.interceptor';
@UseInterceptors(UserSyncInterceptor)
@Controller('book')
export class BooksController {
  constructor(private readonly bookService: BooksService) {}

  @Get()
  async searchBook(
    @Query('query') query: string,
    @Query('telegramId') telegramId: bigint,
    @Query('refresh') refresh?: string,
  ): Promise<any> {
    const bypassCache = refresh === 'true' || refresh === '1';
    return bypassCache
      ? this.bookService.searchBook(telegramId, query, { bypassCache: true })
      : this.bookService.searchBook(telegramId, query);
  }
}

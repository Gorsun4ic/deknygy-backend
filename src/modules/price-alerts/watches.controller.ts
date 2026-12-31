import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { KeyAuthGuard } from '../auth/key-auth.guard';
import { PriceAlertsService } from './price-alerts.service';
import {
  type CreateWatchInput,
  type DeactivateUserWatchesResponse,
  type DeleteWatchResponse,
  type WatchGetListItemResponse,
  type WatchListItemResponse,
} from './price-alerts.types';

@SkipThrottle()
@Controller('api/watches')
@UseGuards(KeyAuthGuard)
export class WatchesController {
  constructor(private readonly priceAlertsService: PriceAlertsService) {}

  @Post()
  async createWatch(
    @Body() body?: CreateWatchInput,
  ): Promise<WatchListItemResponse> {
    return this.priceAlertsService.createWatch(body);
  }

  @Get()
  async listUserWatches(
    @Query('user_id') userId?: string,
  ): Promise<WatchGetListItemResponse[]> {
    return this.priceAlertsService.listUserWatches(userId);
  }

  @Delete(':book_id')
  async deleteWatch(
    @Param('book_id') bookId: string,
    @Query('user_id') userId?: string,
    @Query('watch_type') watchType?: string,
  ): Promise<DeleteWatchResponse> {
    return this.priceAlertsService.deleteWatch(bookId, userId, watchType);
  }

  @Post('users/:user_id/deactivate')
  @HttpCode(HttpStatus.OK)
  async deactivateAllUserWatches(
    @Param('user_id') userId: string,
  ): Promise<DeactivateUserWatchesResponse> {
    return this.priceAlertsService.deactivateAllUserWatches(userId);
  }
}

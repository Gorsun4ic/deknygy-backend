import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { KeyAuthGuard } from '../auth/key-auth.guard';
import { PriceAlertsService } from './price-alerts.service';
import {
  type PendingAlertItemResponse,
  type UpdateAlertStatusInput,
  type UpdateAlertStatusResponse,
} from './price-alerts.types';

@SkipThrottle()
@Controller('api/alerts')
@UseGuards(KeyAuthGuard)
export class AlertsController {
  constructor(private readonly priceAlertsService: PriceAlertsService) {}

  @Get('pending')
  async getPendingAlerts(
    @Query('limit') limit?: string,
  ): Promise<PendingAlertItemResponse[]> {
    return this.priceAlertsService.getPendingAlerts(limit);
  }

  @Patch(':id/status')
  async updateAlertStatus(
    @Param('id') id: string,
    @Body() body?: UpdateAlertStatusInput,
  ): Promise<UpdateAlertStatusResponse> {
    return this.priceAlertsService.updateAlertStatus(id, body);
  }
}

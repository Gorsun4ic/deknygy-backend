import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { AdminExceptionFilter } from '../admin/filters/admin-exception.filter';
import { AdminAuthGuard } from '../admin/guards/admin-auth.guard';
import { PriceAlertsService } from './price-alerts.service';
import {
  type AdminAlertsStatsResponse,
  type PriceCheckRunResponse,
} from './price-alerts.types';

@SkipThrottle()
@Controller('api/admin/alerts')
@UseGuards(AdminAuthGuard)
@UseFilters(AdminExceptionFilter)
export class AdminAlertsController {
  constructor(private readonly priceAlertsService: PriceAlertsService) {}

  @Get('stats')
  async getAlertStats(): Promise<AdminAlertsStatsResponse> {
    return this.priceAlertsService.getAdminStats();
  }

  @Post('run-now')
  @HttpCode(HttpStatus.OK)
  async runNow(): Promise<PriceCheckRunResponse> {
    return this.priceAlertsService.runPriceCheckCycle();
  }
}

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BooksModule } from '../books/books.module';
import { ResilientHttpModule } from '../common/http/resilient-http.module';
import { StoreHealthService } from './store-health.service';
import { TelegramAlertService } from './telegram-alert.service';

@Module({
  imports: [BooksModule, ResilientHttpModule, ConfigModule],
  providers: [StoreHealthService, TelegramAlertService],
  exports: [StoreHealthService, TelegramAlertService],
})
export class HealthCheckModule {}

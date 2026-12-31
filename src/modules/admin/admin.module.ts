import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BooksModule } from '../books/books.module';
import { ResilientHttpModule } from '../common/http/resilient-http.module';
import { HealthCheckModule } from '../health-check/health-check.module';
import { PrismaModule } from '../prisma/prisma.module';
import { AdminController } from './admin.controller';
import { AdminExceptionFilter } from './filters/admin-exception.filter';
import { AdminAuthGuard } from './guards/admin-auth.guard';
import { AdminAnalyticsService } from './services/admin-analytics.service';
import { AdminBroadcastService } from './services/admin-broadcast.service';
import { AdminCatalogService } from './services/admin-catalog.service';
import { AdminFeedbackService } from './services/admin-feedback.service';
import { AdminTelegramService } from './services/admin-telegram.service';
import { AdminUsersService } from './services/admin-users.service';

@Module({
  imports: [
    ConfigModule,
    PrismaModule,
    HealthCheckModule,
    ResilientHttpModule,
    BooksModule,
  ],
  controllers: [AdminController],
  providers: [
    AdminAuthGuard,
    AdminExceptionFilter,
    AdminTelegramService,
    AdminAnalyticsService,
    AdminFeedbackService,
    AdminBroadcastService,
    AdminUsersService,
    AdminCatalogService,
  ],
  exports: [
    AdminAuthGuard,
    AdminExceptionFilter,
    AdminTelegramService,
    AdminAnalyticsService,
    AdminFeedbackService,
    AdminBroadcastService,
    AdminUsersService,
    AdminCatalogService,
  ],
})
export class AdminModule {}

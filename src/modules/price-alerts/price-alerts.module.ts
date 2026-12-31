import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AdminModule } from '../admin/admin.module';
import { BooksModule } from '../books/books.module';
import { PrismaModule } from '../prisma/prisma.module';
import { AdminAlertsController } from './admin-alerts.controller';
import { AlertsController } from './alerts.controller';
import { PriceAlertsService } from './price-alerts.service';
import { WatchesController } from './watches.controller';

@Module({
  imports: [ConfigModule, PrismaModule, BooksModule, AdminModule],
  controllers: [WatchesController, AlertsController, AdminAlertsController],
  providers: [PriceAlertsService],
  exports: [PriceAlertsService],
})
export class PriceAlertsModule {}

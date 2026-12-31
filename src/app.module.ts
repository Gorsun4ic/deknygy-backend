import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { UserModule } from './modules/user/user.module';
import { BooksModule } from './modules/books/books.module';
import { RedisModule } from './modules/redis/redis.module';
import { KeyAuthGuard } from './modules/auth/key-auth.guard';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { ScheduleModule } from '@nestjs/schedule';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core/constants';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { UserSyncInterceptor } from './modules/common/interceptors/usersync.interceptor';
import { TasksModule } from './modules/tasks/tasks.module';
import { AppController } from './app.controller';
import { ProxyPoolModule } from './modules/common/http/proxy-pool.module';
import { AdminModule } from './modules/admin/admin.module';
import { PriceAlertsModule } from './modules/price-alerts/price-alerts.module';

@Module({
  controllers: [AppController],
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ProxyPoolModule,
    AnalyticsModule,
    BooksModule,
    RedisModule,
    UserModule,
    ScheduleModule.forRoot(),
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 10,
      },
    ]),
    TasksModule,
    AdminModule,
    PriceAlertsModule,
  ],
  providers: [
    {
      provide: APP_INTERCEPTOR,
      useClass: UserSyncInterceptor,
    },
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: KeyAuthGuard,
    },
  ],
})
export class AppModule {}

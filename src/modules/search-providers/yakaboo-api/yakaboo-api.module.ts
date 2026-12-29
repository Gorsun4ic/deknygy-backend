import { Module } from '@nestjs/common';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';
import { YakabooApiService } from './yakaboo-api.service';

@Module({
  imports: [ResilientHttpModule],
  providers: [YakabooApiService],
  exports: [YakabooApiService],
})
export class YakabooApiModule {}

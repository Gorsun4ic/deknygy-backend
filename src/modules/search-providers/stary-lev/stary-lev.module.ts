import { Module } from '@nestjs/common';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';
import { StaryLevApiService } from './stary-lev-api.service';

@Module({
  imports: [ResilientHttpModule],
  providers: [StaryLevApiService],
  exports: [StaryLevApiService],
})
export class StaryLevModule {}

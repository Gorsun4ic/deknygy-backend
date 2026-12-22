import { Module } from '@nestjs/common';
import { RidnamovaApiService } from './ridnamova.api.service';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';

@Module({
  imports: [ResilientHttpModule],
  providers: [RidnamovaApiService],
  exports: [RidnamovaApiService],
})
export class RidnamovaApiModule {}
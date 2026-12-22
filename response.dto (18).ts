import { Logger, Module } from '@nestjs/common';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';
import { AprioriApiService } from './apriori-api.service';

@Module({
  imports: [ResilientHttpModule],
  providers: [AprioriApiService, Logger],
  exports: [AprioriApiService],
})
export class AprioriApiModule {}

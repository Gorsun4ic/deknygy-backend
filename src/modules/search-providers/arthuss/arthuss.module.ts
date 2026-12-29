import { Module } from '@nestjs/common';
import { ArthussApiService } from './arthuss.api.service';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';

@Module({
  imports: [ResilientHttpModule],
  providers: [ArthussApiService],
  exports: [ArthussApiService],
})
export class ArthussApiModule {}

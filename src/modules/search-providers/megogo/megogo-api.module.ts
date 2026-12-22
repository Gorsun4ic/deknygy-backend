import { Module } from '@nestjs/common';
import { MegogoApiService } from './megogo-api.service';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';

@Module({
  imports: [ResilientHttpModule],
  providers: [MegogoApiService],
  exports: [MegogoApiService],
})
export class MegogoApiModule {}

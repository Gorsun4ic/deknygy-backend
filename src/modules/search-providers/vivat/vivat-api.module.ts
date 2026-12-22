import { Module } from '@nestjs/common';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';
import { VivatApiService } from './vivat-api.service';

@Module({
  imports: [ResilientHttpModule],
  providers: [VivatApiService],
  exports: [VivatApiService],
})
export class VivatApiModule {}

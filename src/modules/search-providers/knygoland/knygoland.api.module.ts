import { Module } from '@nestjs/common';
import { KnygolandApiService } from './knygoland.api.service';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';

@Module({
  imports: [ResilientHttpModule],
  providers: [KnygolandApiService],
  exports: [KnygolandApiService],
})
export class KnygolandApiModule {}

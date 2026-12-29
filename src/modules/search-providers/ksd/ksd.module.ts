import { Module } from '@nestjs/common';
import { KSDService } from './ksd.service';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';

@Module({
  imports: [ResilientHttpModule],
  providers: [KSDService],
  exports: [KSDService],
})
export class KSDModule {}

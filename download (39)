import { Logger, Module } from '@nestjs/common';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';
import { NashformatApiService } from './nashformat-api.service';

@Module({
  imports: [ResilientHttpModule],
  providers: [NashformatApiService, Logger],
  exports: [NashformatApiService],
})
export class NashformatApiModule {}

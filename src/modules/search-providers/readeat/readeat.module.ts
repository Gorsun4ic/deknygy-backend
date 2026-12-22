import { Module } from '@nestjs/common';
import { ReadEatService } from './readeat.service';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';

@Module({
  imports: [ResilientHttpModule],
  providers: [ReadEatService],
  exports: [ReadEatService],
})
export class ReadEatModule {}

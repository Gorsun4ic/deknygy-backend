import { Module } from '@nestjs/common';
import { BookYeApiService } from './book-ye.api.service';
import { ResilientHttpModule } from '../../common/http/resilient-http.module';

@Module({
  imports: [ResilientHttpModule],
  providers: [BookYeApiService],
  exports: [BookYeApiService],
})
export class BookYeApiModule {}

import { Module, OnModuleInit } from '@nestjs/common';
import { HttpModule, HttpService } from '@nestjs/axios';
import {
  attachResilientInterceptors,
  createBaseAxiosConfig,
} from './resilient-http.config';

@Module({
  imports: [
    HttpModule.registerAsync({
      useFactory: () => createBaseAxiosConfig(),
    }),
  ],
  exports: [HttpModule],
})
export class ResilientHttpModule implements OnModuleInit {
  constructor(private readonly httpService: HttpService) {}

  onModuleInit() {
    attachResilientInterceptors(this.httpService.axiosRef);
  }
}

import { Module, OnModuleInit, Optional } from '@nestjs/common';
import { HttpModule, HttpService } from '@nestjs/axios';
import {
  attachResilientInterceptors,
  createBaseAxiosConfig,
} from './resilient-http.config';
import { ProxyPoolModule } from './proxy-pool.module';
import { ProxyPoolService } from './proxy-pool.service';

@Module({
  imports: [
    ProxyPoolModule,
    HttpModule.registerAsync({
      useFactory: () => createBaseAxiosConfig({ proxyUrl: undefined }),
    }),
  ],
  exports: [HttpModule],
})
export class ResilientHttpModule implements OnModuleInit {
  constructor(
    private readonly httpService: HttpService,
    @Optional() private readonly proxyPool?: ProxyPoolService,
  ) {}

  onModuleInit() {
    attachResilientInterceptors(
      this.httpService.axiosRef,
      { proxyUrl: undefined },
      this.proxyPool,
    );
  }
}

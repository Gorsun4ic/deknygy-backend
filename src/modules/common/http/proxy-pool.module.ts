import { Global, Module } from '@nestjs/common';
import { ProxyPoolService } from './proxy-pool.service';

@Global()
@Module({
  providers: [ProxyPoolService],
  exports: [ProxyPoolService],
})
export class ProxyPoolModule {}

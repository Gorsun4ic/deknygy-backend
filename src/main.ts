import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { config } from 'dotenv';
import { BigIntInterceptor } from './common/interceptors/bigint.interceptor';

config();

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useGlobalInterceptors(new BigIntInterceptor());
  await app.listen(3000, '0.0.0.0');
}
bootstrap();

import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { config } from 'dotenv';
import { BigIntInterceptor } from './modules/common/interceptors/bigint.interceptor';
import { AdminExceptionFilter } from './modules/admin/filters/admin-exception.filter';

config();

function parseAllowedOrigins(raw?: string): Set<string> {
  if (!raw || !raw.trim()) {
    return new Set();
  }
  const origins = new Set<string>();
  for (const token of raw.split(/[\s,;]+/)) {
    const trimmed = token.trim().replace(/\/+$/, '');
    if (!trimmed || trimmed === '*') {
      continue;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin entries
    }
  }
  return origins;
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  const allowedOrigins = parseAllowedOrigins(
    process.env.ADMIN_DASHBOARD_ORIGIN,
  );
  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      // Allow server-to-server requests (curl, Next.js server proxy, health probes) with no Origin
      if (!origin) {
        callback(null, true);
        return;
      }
      const normalized = origin.trim().replace(/\/+$/, '');
      callback(null, allowedOrigins.has(normalized));
    },
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'x-api-key'],
    credentials: false,
  });

  const httpAdapterHost = app.get(HttpAdapterHost);
  app.useGlobalFilters(new AdminExceptionFilter(httpAdapterHost));
  app.useGlobalInterceptors(new BigIntInterceptor());

  const port = Number(process.env.PORT) || 3000;
  await app.listen(port, '0.0.0.0');
}
void bootstrap();

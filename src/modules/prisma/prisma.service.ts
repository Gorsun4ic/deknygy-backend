import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';

const PRISMA_MODELS = new Set([
  'book',
  'format',
  'store',
  'feedback',
  'feedbackCategory',
  'searchLog',
  'sentMessage',
  'storeStatistic',
  'unsuccessfulSearch',
  'user',
  'query',
  'weeklyBroadcast',
  'bookPrice',
  'cacheLog',
  'viewedBook',
  'storeHealthSnapshot',
  'broadcastJob',
  'author',
  'authorAlias',
  'bookAuthor',
  'searchSynonym',
  'priceWatch',
  'priceAlertLog',
]);

function createMockModelDelegate() {
  return {
    findMany: () => Promise.resolve([]),
    findFirst: () => Promise.resolve(null),
    findUnique: () => Promise.resolve(null),
    findFirstOrThrow: () => Promise.resolve(null),
    findUniqueOrThrow: () => Promise.resolve(null),
    create: (args?: { data?: Record<string, unknown> }) =>
      Promise.resolve({ id: 1, ...(args?.data ?? {}) }),
    createMany: () => Promise.resolve({ count: 0 }),
    update: (args?: { data?: Record<string, unknown> }) =>
      Promise.resolve({ id: 1, ...(args?.data ?? {}) }),
    updateMany: () => Promise.resolve({ count: 0 }),
    upsert: (args?: { create?: Record<string, unknown> }) =>
      Promise.resolve({ id: 1, ...(args?.create ?? {}) }),
    delete: () => Promise.resolve({}),
    deleteMany: () => Promise.resolve({ count: 0 }),
    count: () => Promise.resolve(0),
    groupBy: () => Promise.resolve([]),
    aggregate: () => Promise.resolve({ _count: 0 }),
  };
}

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);
  private readonly pool: Pool;
  private isMockMode: boolean;

  constructor() {
    const connectionString = process.env.DATABASE_URL;
    const pool = new Pool({
      connectionString:
        connectionString || 'postgresql://localhost:5432/postgres',
    });
    const adapter = new PrismaPg(pool);
    super({ adapter });

    this.pool = pool;
    this.isMockMode = !connectionString;

    if (!connectionString) {
      this.logger.warn(
        'DATABASE_URL is not set — running PrismaService in mock fallback mode',
      );
    }

    const mockDelegate = createMockModelDelegate();

    return new Proxy(this, {
      get(target, prop, receiver) {
        if (target.isMockMode && typeof prop === 'string') {
          if (PRISMA_MODELS.has(prop)) {
            return mockDelegate;
          }
          if (prop === '$queryRaw' || prop === '$queryRawUnsafe') {
            return () => Promise.resolve([]);
          }
          if (prop === '$executeRaw' || prop === '$executeRawUnsafe') {
            return () => Promise.resolve(0);
          }
          if (prop === '$transaction') {
            return async (arg: unknown) => {
              if (Array.isArray(arg)) {
                return Promise.all(arg);
              }
              if (typeof arg === 'function') {
                return (arg as (tx: PrismaService) => Promise<unknown>)(
                  receiver as PrismaService,
                );
              }
              return [];
            };
          }
        }
        return Reflect.get(target, prop, target) as unknown;
      },
    });
  }

  async onModuleInit() {
    if (this.isMockMode) {
      return;
    }
    try {
      await this.$connect();
    } catch (error) {
      this.logger.warn(
        `Database connection failed — falling back to mock mode: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.isMockMode = true;
    }
  }

  async onModuleDestroy() {
    if (!this.isMockMode) {
      await this.$disconnect();
    }
    await this.pool.end().catch(() => undefined);
  }
}

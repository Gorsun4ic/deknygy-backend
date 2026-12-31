import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import Redis from 'ioredis';

interface MemoryEntry {
  value: string;
  expiresAt?: number;
}

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  private useMemoryFallback = false;
  private readonly memoryStore = new Map<string, MemoryEntry>();
  private readonly rateLimitStore = new Map<string, number[]>();

  async onModuleInit() {
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) {
      this.useMemoryFallback = true;
      this.logger.warn(
        'REDIS_URL is not set — using in-memory fallback for RedisService',
      );
      return;
    }

    try {
      this.client = new Redis(redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        retryStrategy: () => null,
      });

      this.client.on('error', (err) => {
        if (!this.useMemoryFallback) {
          this.logger.warn(
            `Redis connection error — switching to in-memory fallback: ${err.message}`,
          );
          this.useMemoryFallback = true;
        }
      });

      this.client.on('connect', () => {
        this.logger.log('Redis connected');
      });

      await this.client.connect();
    } catch (error) {
      this.logger.warn(
        `Failed to connect to Redis — using in-memory fallback: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.useMemoryFallback = true;
      this.client?.disconnect();
      this.client = null;
    }
  }

  async onModuleDestroy() {
    if (this.client && !this.useMemoryFallback) {
      await this.client.quit().catch(() => undefined);
    }
  }

  private getMemoryValue(key: string): string | null {
    const entry = this.memoryStore.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt !== undefined && Date.now() > entry.expiresAt) {
      this.memoryStore.delete(key);
      return null;
    }
    return entry.value;
  }

  async get(key: string): Promise<string | null> {
    if (this.useMemoryFallback || !this.client) {
      return Promise.resolve(this.getMemoryValue(key));
    }
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (this.useMemoryFallback || !this.client) {
      const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined;
      this.memoryStore.set(key, { value, expiresAt });
      return Promise.resolve();
    }
    if (ttlSeconds) {
      await this.client.set(key, value, 'EX', ttlSeconds);
    } else {
      await this.client.set(key, value);
    }
  }

  async del(key: string): Promise<void> {
    if (this.useMemoryFallback || !this.client) {
      this.memoryStore.delete(key);
      return Promise.resolve();
    }
    await this.client.del(key);
  }

  /**
   * Safely deletes all keys matching a prefix using non-blocking cursor SCAN + DEL
   * (never uses blocking KEYS *). Also supports the in-memory fallback store.
   */
  async deleteByPrefix(prefix: string): Promise<number> {
    if (!prefix || typeof prefix !== 'string') {
      return 0;
    }

    if (this.useMemoryFallback || !this.client) {
      let deleted = 0;
      for (const key of Array.from(this.memoryStore.keys())) {
        if (key.startsWith(prefix)) {
          this.memoryStore.delete(key);
          deleted += 1;
        }
      }
      return deleted;
    }

    let cursor = '0';
    let totalDeleted = 0;
    const matchPattern = `${prefix}*`;

    do {
      const [nextCursor, keys] = await this.client.scan(
        cursor,
        'MATCH',
        matchPattern,
        'COUNT',
        200,
      );
      cursor = nextCursor;

      if (Array.isArray(keys) && keys.length > 0) {
        const deleted = await this.client.del(...keys);
        totalDeleted += Number(deleted) || 0;
      }
    } while (cursor !== '0');

    return totalDeleted;
  }

  /**
   * Acquires a short-lived distributed lock (SET NX EX) with in-memory fallback.
   * Returns true if acquired, false if already held by another runner.
   */
  async acquireLock(
    key: string,
    token: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    if (!key || !token || ttlSeconds <= 0) {
      return false;
    }

    if (this.useMemoryFallback || !this.client) {
      const existing = this.getMemoryValue(key);
      if (existing !== null) {
        return false;
      }
      this.memoryStore.set(key, {
        value: token,
        expiresAt: Date.now() + ttlSeconds * 1000,
      });
      return true;
    }

    try {
      const result = await this.client.set(key, token, 'EX', ttlSeconds, 'NX');
      return result === 'OK';
    } catch (error) {
      this.logger.warn(
        `Redis acquireLock failed for "${key}", allowing local guard fallback: ${error instanceof Error ? error.message : String(error)}`,
      );
      return true;
    }
  }

  /**
   * Releases a previously acquired lock only if the stored token matches.
   */
  async releaseLock(key: string, token: string): Promise<void> {
    if (!key || !token) {
      return;
    }

    if (this.useMemoryFallback || !this.client) {
      const existing = this.getMemoryValue(key);
      if (existing === token) {
        this.memoryStore.delete(key);
      }
      return;
    }

    try {
      const current = await this.client.get(key);
      if (current === token) {
        await this.client.del(key);
      }
    } catch (error) {
      this.logger.warn(
        `Redis releaseLock failed for "${key}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Rate limiting using sliding window algorithm
   * @param key - Unique identifier for the rate limit (e.g., user ID)
   * @param limit - Maximum number of requests allowed
   * @param windowSeconds - Time window in seconds
   * @returns true if request is allowed, false if rate limit exceeded
   */
  async checkRateLimit(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<boolean> {
    const rateLimitKey = `rate_limit:${key}`;
    const now = Date.now();
    const windowStart = now - windowSeconds * 1000;

    if (this.useMemoryFallback || !this.client) {
      const timestamps = (this.rateLimitStore.get(rateLimitKey) || []).filter(
        (ts) => ts > windowStart,
      );
      if (timestamps.length >= limit) {
        this.rateLimitStore.set(rateLimitKey, timestamps);
        return Promise.resolve(false);
      }
      timestamps.push(now);
      this.rateLimitStore.set(rateLimitKey, timestamps);
      return Promise.resolve(true);
    }

    // Use a sorted set to store request timestamps
    // Remove old entries outside the window
    await this.client.zremrangebyscore(rateLimitKey, 0, windowStart);

    // Count current requests in the window
    const count = await this.client.zcard(rateLimitKey);

    if (count >= limit) {
      return false; // Rate limit exceeded
    }

    // Add current request timestamp
    await this.client.zadd(rateLimitKey, now, `${now}-${Math.random()}`);
    // Set expiration for the key (window + 1 second buffer)
    await this.client.expire(rateLimitKey, windowSeconds + 1);

    return true; // Request allowed
  }

  /**
   * Get remaining requests in the current window
   * @param key - Unique identifier for the rate limit
   * @param limit - Maximum number of requests allowed
   * @param windowSeconds - Time window in seconds
   * @returns Number of remaining requests
   */
  async getRemainingRequests(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<number> {
    const rateLimitKey = `rate_limit:${key}`;
    const now = Date.now();
    const windowStart = now - windowSeconds * 1000;

    if (this.useMemoryFallback || !this.client) {
      const timestamps = (this.rateLimitStore.get(rateLimitKey) || []).filter(
        (ts) => ts > windowStart,
      );
      this.rateLimitStore.set(rateLimitKey, timestamps);
      return Promise.resolve(Math.max(0, limit - timestamps.length));
    }

    // Remove old entries outside the window
    await this.client.zremrangebyscore(rateLimitKey, 0, windowStart);

    // Count current requests in the window
    const count = await this.client.zcard(rateLimitKey);

    return Math.max(0, limit - count);
  }

  async getJson<T>(key: string): Promise<T | null> {
    const data = await this.get(key);
    return data ? (JSON.parse(data) as T) : null;
  }

  async setJson(
    key: string,
    value: object,
    ttlSeconds?: number,
  ): Promise<void> {
    const stringValue = JSON.stringify(value, (_k, val) =>
      typeof val === 'bigint' ? val.toString() : (val as unknown as string),
    );
    await this.set(key, stringValue, ttlSeconds);
  }
}

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { QueryNormalizer } from '../utils/query-normalizer';

export interface SearchSynonymItem {
  id: number;
  source_term: string;
  target_term: string;
  created_at: string;
}

export interface AppliedSynonymMatch {
  source_term: string;
  target_term: string;
}

export interface SynonymResolutionResult {
  rewrittenQuery: string;
  appliedSynonym: AppliedSynonymMatch | null;
}

interface CachedSynonymEntry {
  sourceTerm: string;
  targetTerm: string;
}

const SYNONYM_REDIS_KEY = 'search:synonyms:map:v1';
const SYNONYM_REDIS_TTL_SECONDS = 300;
const SYNONYM_MEMORY_TTL_MS = 60_000;
const MAX_TERM_LENGTH = 200;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toIso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

@Injectable()
export class SearchSynonymsService {
  private readonly logger = new Logger(SearchSynonymsService.name);
  private memoryCache: CachedSynonymEntry[] | null = null;
  private memoryCacheExpiresAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  normalizeSourceTerm(raw: string): string {
    return QueryNormalizer.normalize(raw).cleaned;
  }

  private validateTerm(raw: unknown, fieldName: string): string {
    if (typeof raw !== 'string') {
      throw new BadRequestException(
        `Field "${fieldName}" must be a non-empty string`,
      );
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_TERM_LENGTH) {
      throw new BadRequestException(
        `Field "${fieldName}" must be between 1 and ${MAX_TERM_LENGTH} characters`,
      );
    }
    return trimmed;
  }

  async invalidateCache(): Promise<void> {
    this.memoryCache = null;
    this.memoryCacheExpiresAt = 0;
    if (this.redisService) {
      try {
        await this.redisService.del(SYNONYM_REDIS_KEY);
      } catch (error) {
        this.logger.warn(
          `Failed to invalidate synonym Redis cache: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async loadSynonymsMap(): Promise<CachedSynonymEntry[]> {
    const now = Date.now();
    if (this.memoryCache && now < this.memoryCacheExpiresAt) {
      return this.memoryCache;
    }

    if (this.redisService) {
      try {
        const cached =
          await this.redisService.getJson<CachedSynonymEntry[]>(
            SYNONYM_REDIS_KEY,
          );
        if (Array.isArray(cached)) {
          this.memoryCache = cached;
          this.memoryCacheExpiresAt = now + SYNONYM_MEMORY_TTL_MS;
          return cached;
        }
      } catch (error) {
        this.logger.warn(
          `Redis synonym cache read failed, falling back to DB: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    try {
      const rows = await this.prisma.searchSynonym.findMany({
        select: {
          sourceTerm: true,
          targetTerm: true,
        },
        orderBy: { createdAt: 'desc' },
      });

      const entries: CachedSynonymEntry[] = Array.isArray(rows)
        ? rows
            .filter((r) => Boolean(r.sourceTerm && r.targetTerm))
            .map((r) => ({
              sourceTerm: r.sourceTerm,
              targetTerm: r.targetTerm,
            }))
            .sort((a, b) => b.sourceTerm.length - a.sourceTerm.length)
        : [];

      this.memoryCache = entries;
      this.memoryCacheExpiresAt = now + SYNONYM_MEMORY_TTL_MS;

      if (this.redisService) {
        await this.redisService
          .setJson(SYNONYM_REDIS_KEY, entries, SYNONYM_REDIS_TTL_SECONDS)
          .catch(() => undefined);
      }

      return entries;
    } catch (error) {
      this.logger.warn(
        `DB synonym load failed (degrading gracefully): ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  /**
   * Resolves a cleaned query against admin-configured synonym overrides.
   * Matches exact full query first, then whole-word/phrase tokens (longest first).
   */
  async resolveSynonym(cleanedQuery: string): Promise<SynonymResolutionResult> {
    if (!cleanedQuery || cleanedQuery.trim().length === 0) {
      return { rewrittenQuery: cleanedQuery, appliedSynonym: null };
    }

    const entries = await this.loadSynonymsMap();
    if (entries.length === 0) {
      return { rewrittenQuery: cleanedQuery, appliedSynonym: null };
    }

    // 1. Exact full-query match
    for (const entry of entries) {
      if (cleanedQuery === entry.sourceTerm) {
        const normalizedTarget =
          QueryNormalizer.normalize(entry.targetTerm).cleaned ||
          entry.targetTerm.trim().toLowerCase();
        return {
          rewrittenQuery: normalizedTarget,
          appliedSynonym: {
            source_term: entry.sourceTerm,
            target_term: entry.targetTerm,
          },
        };
      }
    }

    // 2. Whole-word / phrase match (longest sourceTerm first)
    for (const entry of entries) {
      if (entry.sourceTerm.length < 2) {
        continue;
      }
      const pattern = new RegExp(
        `(^|\\s)${escapeRegex(entry.sourceTerm)}(?=\\s|$)`,
        'u',
      );
      if (pattern.test(cleanedQuery)) {
        const normalizedTarget =
          QueryNormalizer.normalize(entry.targetTerm).cleaned ||
          entry.targetTerm.trim().toLowerCase();
        const replaced = cleanedQuery
          .replace(pattern, `$1${normalizedTarget}`)
          .replace(/\s+/g, ' ')
          .trim();
        if (replaced && replaced !== cleanedQuery) {
          return {
            rewrittenQuery: replaced,
            appliedSynonym: {
              source_term: entry.sourceTerm,
              target_term: entry.targetTerm,
            },
          };
        }
      }
    }

    return { rewrittenQuery: cleanedQuery, appliedSynonym: null };
  }

  async listSynonyms(): Promise<SearchSynonymItem[]> {
    const rows = await this.prisma.searchSynonym.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    return (rows ?? []).map((row) => ({
      id: row.id,
      source_term: row.sourceTerm,
      target_term: row.targetTerm,
      created_at: toIso(row.createdAt),
    }));
  }

  async upsertSynonym(
    rawSource: unknown,
    rawTarget: unknown,
  ): Promise<SearchSynonymItem> {
    const validatedSource = this.validateTerm(rawSource, 'source_term');
    const validatedTarget = this.validateTerm(rawTarget, 'target_term');
    const normalizedSource = this.normalizeSourceTerm(validatedSource);

    if (!normalizedSource) {
      throw new BadRequestException(
        'Field "source_term" must contain searchable characters',
      );
    }

    const saved = await this.prisma.searchSynonym.upsert({
      where: { sourceTerm: normalizedSource },
      update: { targetTerm: validatedTarget },
      create: {
        sourceTerm: normalizedSource,
        targetTerm: validatedTarget,
      },
    });

    await this.invalidateCache();

    return {
      id: saved.id,
      source_term: saved.sourceTerm,
      target_term: saved.targetTerm,
      created_at: toIso(saved.createdAt),
    };
  }

  async deleteSynonym(rawId: string): Promise<{ ok: true }> {
    const trimmed = (rawId || '').trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new BadRequestException('Synonym id must be a positive integer');
    }
    const id = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new BadRequestException('Synonym id must be a positive integer');
    }

    const existing = await this.prisma.searchSynonym.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException(`Search synonym ${id} not found`);
    }

    await this.prisma.searchSynonym.delete({ where: { id } });
    await this.invalidateCache();

    return { ok: true };
  }
}

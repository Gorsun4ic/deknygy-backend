import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  AdminTelegramService,
  type DirectMessageResult,
} from './admin-telegram.service';

export type TopUsersPeriod = 'all_time' | '30d' | '7d';

export interface AdminTopUserItem {
  user_id: string;
  username: string | null;
  first_name: string | null;
  total_searches: number;
  successful_searches: number;
  registered_at: string;
  last_active_at: string | null;
}

export interface AdminUserLookupResponse {
  user_id: string;
  username: string | null;
  first_name: string | null;
  total_searches: number;
  successful_searches: number;
  feedback_count: number;
  registered_at: string;
  last_active_at: string | null;
}

export interface AdminUserSearchItem {
  id: number;
  query: string;
  results_count: number;
  status: string;
  created_at: string;
}

export interface AdminUserSearchesResponse {
  items: AdminUserSearchItem[];
  total: number;
  page: number;
  limit: number;
}

export interface AdminUserFeedbackItem {
  id: string;
  user_id: string;
  message: string;
  reviewed: boolean;
  admin_reply_text: string | null;
  replied_at: string | null;
  created_at: string;
}

export interface AdminUserFeedbacksResponse {
  total: number;
  page: number;
  limit: number;
  items: AdminUserFeedbackItem[];
}

interface TopUserRow {
  user_id: string | bigint | number;
  username: string | null;
  total_searches: number | bigint | string;
  successful_searches: number | bigint | string;
  registered_at: Date | string;
  last_active_at: Date | string | null;
}

interface ResolvedUserRecord {
  id: bigint;
  telegramId: bigint;
  username: string | null;
  firstSeen: Date;
  lastActive: Date;
}

function toCount(value: number | bigint | string | null | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function toIso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return toIso(value);
}

@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly telegramService: AdminTelegramService,
  ) {}

  parseTopUsersQuery(query: {
    limit?: string;
    period?: string;
    exclude_admin?: string;
  }): {
    limit: number;
    period: TopUsersPeriod;
    excludeAdmin: boolean;
  } {
    let limit = 50;
    if (query.limit !== undefined && query.limit !== '') {
      if (!/^\d+$/.test(query.limit)) {
        throw new BadRequestException(
          'limit must be an integer between 1 and 200',
        );
      }
      limit = Number.parseInt(query.limit, 10);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        throw new BadRequestException(
          'limit must be an integer between 1 and 200',
        );
      }
    }

    const rawPeriod = query.period ?? 'all_time';
    if (rawPeriod !== 'all_time' && rawPeriod !== '30d' && rawPeriod !== '7d') {
      throw new BadRequestException(
        'period must be one of "all_time", "30d", or "7d"',
      );
    }

    let excludeAdmin = false;
    if (query.exclude_admin !== undefined && query.exclude_admin !== '') {
      if (query.exclude_admin === 'true') {
        excludeAdmin = true;
      } else if (query.exclude_admin === 'false') {
        excludeAdmin = false;
      } else {
        throw new BadRequestException(
          'exclude_admin must be "true" or "false"',
        );
      }
    }

    return { limit, period: rawPeriod, excludeAdmin };
  }

  parseSearchesQuery(query: { page?: string; limit?: string }): {
    page: number;
    limit: number;
  } {
    let page = 1;
    if (query.page !== undefined && query.page !== '') {
      if (!/^\d+$/.test(query.page)) {
        throw new BadRequestException('page must be a positive integer');
      }
      page = Number.parseInt(query.page, 10);
      if (!Number.isSafeInteger(page) || page < 1) {
        throw new BadRequestException('page must be a positive integer');
      }
    }

    let limit = 50;
    if (query.limit !== undefined && query.limit !== '') {
      if (!/^\d+$/.test(query.limit)) {
        throw new BadRequestException(
          'limit must be an integer between 1 and 100',
        );
      }
      limit = Number.parseInt(query.limit, 10);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new BadRequestException(
          'limit must be an integer between 1 and 100',
        );
      }
    }

    return { page, limit };
  }

  parseFeedbacksQuery(query: { page?: string; limit?: string }): {
    page: number;
    limit: number;
  } {
    let page = 1;
    if (query.page !== undefined && query.page !== '') {
      if (!/^\d+$/.test(query.page)) {
        throw new BadRequestException('page must be a positive integer');
      }
      page = Number.parseInt(query.page, 10);
      if (!Number.isSafeInteger(page) || page < 1) {
        throw new BadRequestException('page must be a positive integer');
      }
    }

    let limit = 20;
    if (query.limit !== undefined && query.limit !== '') {
      if (!/^\d+$/.test(query.limit)) {
        throw new BadRequestException(
          'limit must be an integer between 1 and 100',
        );
      }
      limit = Number.parseInt(query.limit, 10);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new BadRequestException(
          'limit must be an integer between 1 and 100',
        );
      }
    }

    return { page, limit };
  }

  async getTopUsers(
    params: {
      limit: number;
      period: TopUsersPeriod;
      excludeAdmin: boolean;
    },
    now: Date = new Date(),
  ): Promise<AdminTopUserItem[]> {
    const conditions: Prisma.Sql[] = [];

    if (params.period === '7d' || params.period === '30d') {
      const days = params.period === '7d' ? 7 : 30;
      const cutoff = new Date(now.getTime() - days * 86_400_000);
      conditions.push(Prisma.sql`sl."searchedAt" >= ${cutoff}`);
    }

    const baseExcluded = this.telegramService.getExcludedUserBigInts();
    const extraAdmins = params.excludeAdmin
      ? this.telegramService.getAdminTelegramBigInts()
      : [];
    const excludedSet = new Set<string>();
    const excludedIds: bigint[] = [];
    for (const id of [...baseExcluded, ...extraAdmins]) {
      const key = id.toString();
      if (!excludedSet.has(key)) {
        excludedSet.add(key);
        excludedIds.push(id);
      }
    }

    if (excludedIds.length > 0) {
      conditions.push(
        Prisma.sql`u."telegramId" NOT IN (${Prisma.join(excludedIds)})`,
      );
    }

    const whereClause =
      conditions.length > 0
        ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
        : Prisma.empty;

    const rows = await this.prisma.$queryRaw<TopUserRow[]>(Prisma.sql`
      SELECT
        u."telegramId"::text AS user_id,
        u."username" AS username,
        COUNT(sl."id")::int AS total_searches,
        COUNT(sl."id") FILTER (WHERE sl."status" = 'SUCCESS')::int AS successful_searches,
        u."firstSeen" AS registered_at,
        COALESCE(MAX(sl."searchedAt"), u."lastActive") AS last_active_at
      FROM "User" u
      INNER JOIN "SearchLog" sl ON sl."userId" = u."id"
      ${whereClause}
      GROUP BY u."id", u."telegramId", u."username", u."firstSeen", u."lastActive"
      ORDER BY total_searches DESC, successful_searches DESC, last_active_at DESC
      LIMIT ${params.limit}
    `);

    return (rows ?? []).map((row) => ({
      user_id: String(row.user_id),
      username: row.username ?? null,
      first_name: null,
      total_searches: toCount(row.total_searches),
      successful_searches: toCount(row.successful_searches),
      registered_at: toIso(row.registered_at),
      last_active_at: toIsoOrNull(row.last_active_at),
    }));
  }

  private async findUserByIdentifier(
    rawUserId: string,
  ): Promise<ResolvedUserRecord> {
    const trimmed = (rawUserId || '').trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new BadRequestException('user_id must be a numeric identifier');
    }

    let parsedId: bigint;
    try {
      parsedId = BigInt(trimmed);
    } catch {
      throw new BadRequestException('user_id is out of valid range');
    }

    const byTelegramId = await this.prisma.user.findUnique({
      where: { telegramId: parsedId },
      select: {
        id: true,
        telegramId: true,
        username: true,
        firstSeen: true,
        lastActive: true,
      },
    });
    if (byTelegramId) {
      return byTelegramId;
    }

    const byInternalId = await this.prisma.user.findUnique({
      where: { id: parsedId },
      select: {
        id: true,
        telegramId: true,
        username: true,
        firstSeen: true,
        lastActive: true,
      },
    });
    if (byInternalId) {
      return byInternalId;
    }

    throw new NotFoundException(`User ${trimmed} not found`);
  }

  async lookupUser(rawQuery?: string): Promise<AdminUserLookupResponse> {
    if (typeof rawQuery !== 'string') {
      throw new BadRequestException('Query parameter "q" is required');
    }
    const cleaned = rawQuery.trim().replace(/^@+/, '');
    if (cleaned.length === 0 || cleaned.length > 128) {
      throw new BadRequestException(
        'Query parameter "q" must be between 1 and 128 characters',
      );
    }

    let user: ResolvedUserRecord | null = null;

    if (/^\d+$/.test(cleaned)) {
      try {
        const telegramId = BigInt(cleaned);
        user = await this.prisma.user.findUnique({
          where: { telegramId },
          select: {
            id: true,
            telegramId: true,
            username: true,
            firstSeen: true,
            lastActive: true,
          },
        });
      } catch {
        user = null;
      }
    }

    if (!user) {
      user = await this.prisma.user.findFirst({
        where: {
          username: {
            equals: cleaned,
            mode: 'insensitive',
          },
        },
        select: {
          id: true,
          telegramId: true,
          username: true,
          firstSeen: true,
          lastActive: true,
        },
      });
    }

    if (!user) {
      throw new NotFoundException(`User "${cleaned}" not found`);
    }

    const [totalSearches, successfulSearches, feedbackCount, lastSearch] =
      await Promise.all([
        this.prisma.searchLog.count({ where: { userId: user.id } }),
        this.prisma.searchLog.count({
          where: { userId: user.id, status: 'SUCCESS' },
        }),
        this.prisma.feedback.count({ where: { userId: user.id } }),
        this.prisma.searchLog.findFirst({
          where: { userId: user.id },
          orderBy: { searchedAt: 'desc' },
          select: { searchedAt: true },
        }),
      ]);

    let lastActiveAt: Date | null = user.lastActive ?? null;
    if (
      lastSearch?.searchedAt &&
      (!lastActiveAt || lastSearch.searchedAt > lastActiveAt)
    ) {
      lastActiveAt = lastSearch.searchedAt;
    }

    return {
      user_id: String(user.telegramId),
      username: user.username ?? null,
      first_name: null,
      total_searches: totalSearches,
      successful_searches: successfulSearches,
      feedback_count: feedbackCount,
      registered_at: toIso(user.firstSeen),
      last_active_at: toIsoOrNull(lastActiveAt),
    };
  }

  async getUserSearches(
    rawUserId: string,
    params: { page: number; limit: number },
  ): Promise<AdminUserSearchesResponse> {
    const user = await this.findUserByIdentifier(rawUserId);
    const { page, limit } = params;

    const [rows, total] = await Promise.all([
      this.prisma.searchLog.findMany({
        where: { userId: user.id },
        orderBy: [{ searchedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        include: {
          query: {
            select: {
              query: true,
            },
          },
        },
      }),
      this.prisma.searchLog.count({ where: { userId: user.id } }),
    ]);

    return {
      items: rows.map((row) => ({
        id: row.id,
        query: row.query?.query ?? '',
        results_count: row.resultCount,
        status: row.status,
        created_at: toIso(row.searchedAt),
      })),
      total,
      page,
      limit,
    };
  }

  async getUserFeedbacks(
    rawUserId: string,
    params: { page: number; limit: number },
  ): Promise<AdminUserFeedbacksResponse> {
    // Intentionally does NOT filter EXCLUDED_USER_IDS (same debugging exception as lookupUser & getUserSearches)
    const user = await this.findUserByIdentifier(rawUserId);
    const { page, limit } = params;

    const [rows, total] = await Promise.all([
      this.prisma.feedback.findMany({
        where: { userId: user.id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        include: {
          category: {
            select: {
              key: true,
              description: true,
            },
          },
        },
      }),
      this.prisma.feedback.count({ where: { userId: user.id } }),
    ]);

    return {
      total,
      page,
      limit,
      items: rows.map((row) => ({
        id: String(row.id),
        user_id: String(user.telegramId),
        message:
          row.message ?? row.category?.description ?? row.category?.key ?? '',
        reviewed: Boolean(row.reviewed),
        admin_reply_text: row.adminReplyText ?? null,
        replied_at: toIsoOrNull(row.repliedAt),
        created_at: toIso(row.createdAt),
      })),
    };
  }

  async sendDirectMessage(
    rawUserId: string,
    rawText: unknown,
  ): Promise<DirectMessageResult> {
    const text = this.telegramService.validateMessageText(rawText);
    const user = await this.findUserByIdentifier(rawUserId);
    return this.telegramService.sendDirectMessage(
      String(user.telegramId),
      text,
    );
  }
}

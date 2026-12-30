import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { Prisma, SearchStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminTelegramService } from './admin-telegram.service';

export type AnalyticsRange = 'daily' | 'monthly' | 'all_time';

export type DailySearchStatusFilter = 'all' | 'zero_results' | 'error';

export type DailySearchItemStatus = 'success' | 'zero_results' | 'error';

export interface AdminAnalyticsMetrics {
  total_searches: number;
  successful_searches: number;
  failed_searches: number;
  unique_searching_users: number;
  new_registered_users: number;
  new_users_who_searched: number;
  registered_users?: number;
  feedbacks_count?: number;
}

export interface AdminAnalyticsSeriesPoint {
  period: string;
  total_searches: number;
  successful_searches: number;
  failed_searches: number;
  unique_searching_users: number;
  new_registered_users: number;
  new_users_who_searched: number;
}

export interface AdminAnalyticsResponse {
  range: AnalyticsRange;
  totals: AdminAnalyticsMetrics;
  series: AdminAnalyticsSeriesPoint[];
}

export interface FailedQueryLogItem {
  query: string;
  count: number;
  last_seen_at: string;
  failure_type: 'zero_results' | 'error';
}

export interface QueryDistributionItem {
  query_count: number;
  user_count: number;
}

export interface QueryDistributionResponse {
  zero_query_users: number;
  distribution: QueryDistributionItem[];
}

export interface DailySearchItem {
  id: string;
  user_id: string;
  username: string | null;
  query: string;
  results_count: number;
  status: DailySearchItemStatus;
  created_at: string;
}

export interface DailySearchesResponse {
  date: string;
  total: number;
  page: number;
  limit: number;
  items: DailySearchItem[];
}

interface SearchBucketRow {
  period: string;
  total_searches: number | bigint | string;
  successful_searches: number | bigint | string;
  failed_searches: number | bigint | string;
  unique_searching_users: number | bigint | string;
  new_users_who_searched: number | bigint | string;
}

interface RegistrationBucketRow {
  period: string;
  new_registered_users: number | bigint | string;
}

interface DistinctWindowTotalsRow {
  unique_searching_users: number | bigint | string;
  new_users_who_searched: number | bigint | string;
}

interface FailedQueryRow {
  query: string;
  count: number | bigint | string;
  last_seen_at: Date | string;
  failed_count: number | bigint | string;
  zero_results_count: number | bigint | string;
}

interface QueryDistributionRow {
  query_count: number | bigint | string;
  user_count: number | bigint | string;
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

function formatUtcDay(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatUtcMonth(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function mapDailySearchStatus(
  status: SearchStatus,
  resultCount: number,
): DailySearchItemStatus {
  if (status === SearchStatus.FAILED) {
    return 'error';
  }
  if (status === SearchStatus.NO_RESULTS || resultCount === 0) {
    return 'zero_results';
  }
  return 'success';
}

export function buildAllTimeMonthRange(
  earliestPeriod: string | null,
  now: Date = new Date(),
): string[] {
  if (!earliestPeriod || !/^\d{4}-\d{2}$/.test(earliestPeriod)) {
    return [];
  }

  const [startYearStr, startMonthStr] = earliestPeriod.split('-');
  const startYear = Number.parseInt(startYearStr, 10);
  const startMonthIdx = Number.parseInt(startMonthStr, 10) - 1;
  const endYear = now.getUTCFullYear();
  const endMonthIdx = now.getUTCMonth();

  if (
    startYear > endYear ||
    (startYear === endYear && startMonthIdx > endMonthIdx)
  ) {
    return [earliestPeriod];
  }

  const periods: string[] = [];
  let year = startYear;
  let monthIdx = startMonthIdx;
  while (year < endYear || (year === endYear && monthIdx <= endMonthIdx)) {
    periods.push(`${year}-${String(monthIdx + 1).padStart(2, '0')}`);
    monthIdx += 1;
    if (monthIdx > 11) {
      monthIdx = 0;
      year += 1;
    }
  }
  return periods;
}

export function buildAnalyticsWindow(
  range: 'daily' | 'monthly',
  now: Date = new Date(),
): {
  periods: string[];
  windowStart: Date;
  windowEndExclusive: Date;
  pgFormat: 'YYYY-MM-DD' | 'YYYY-MM';
} {
  if (range === 'daily') {
    const todayUtc = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
    );
    const periods: string[] = [];
    for (let offset = 29; offset >= 0; offset -= 1) {
      const d = new Date(todayUtc - offset * 86_400_000);
      periods.push(formatUtcDay(d));
    }
    const windowStart = new Date(todayUtc - 29 * 86_400_000);
    const windowEndExclusive = new Date(todayUtc + 86_400_000);
    return {
      periods,
      windowStart,
      windowEndExclusive,
      pgFormat: 'YYYY-MM-DD',
    };
  }

  const currentYear = now.getUTCFullYear();
  const currentMonth = now.getUTCMonth();
  const periods: string[] = [];
  for (let offset = 11; offset >= 0; offset -= 1) {
    const d = new Date(Date.UTC(currentYear, currentMonth - offset, 1));
    periods.push(formatUtcMonth(d));
  }
  const windowStart = new Date(Date.UTC(currentYear, currentMonth - 11, 1));
  const windowEndExclusive = new Date(
    Date.UTC(currentYear, currentMonth + 1, 1),
  );
  return {
    periods,
    windowStart,
    windowEndExclusive,
    pgFormat: 'YYYY-MM',
  };
}

@Injectable()
export class AdminAnalyticsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly telegramService?: AdminTelegramService,
  ) {}

  private getExcludedUserIds(includeAllAdmins: boolean = false): bigint[] {
    const baseExcluded = this.telegramService?.getExcludedUserBigInts() ?? [];
    if (!includeAllAdmins) {
      return baseExcluded;
    }
    const admins = this.telegramService?.getAdminTelegramBigInts() ?? [];
    const seen = new Set<string>();
    const merged: bigint[] = [];
    for (const id of [...baseExcluded, ...admins]) {
      const key = id.toString();
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(id);
      }
    }
    return merged;
  }

  parseRange(rawRange?: string): AnalyticsRange {
    if (!rawRange || rawRange === 'daily') {
      return 'daily';
    }
    if (rawRange === 'monthly' || rawRange === 'all_time') {
      return rawRange;
    }
    throw new BadRequestException(
      'Invalid range parameter. Expected "daily", "monthly", or "all_time".',
    );
  }

  parseExcludeAdmin(raw?: string): boolean {
    if (raw === undefined || raw === '' || raw === 'false') {
      return false;
    }
    if (raw === 'true') {
      return true;
    }
    throw new BadRequestException('exclude_admin must be "true" or "false"');
  }

  parseFailedQueriesParams(query: { days?: string; limit?: string }): {
    days: number;
    limit: number;
  } {
    let days = 30;
    if (query.days !== undefined && query.days !== '') {
      if (!/^\d+$/.test(query.days)) {
        throw new BadRequestException(
          'days must be an integer between 1 and 365',
        );
      }
      days = Number.parseInt(query.days, 10);
      if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
        throw new BadRequestException(
          'days must be an integer between 1 and 365',
        );
      }
    }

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

    return { days, limit };
  }

  parseDailySearchesParams(
    query: {
      date?: string;
      status?: string;
      page?: string;
      limit?: string;
    },
    now: Date = new Date(),
  ): {
    date: string;
    status: DailySearchStatusFilter;
    page: number;
    limit: number;
  } {
    const rawDate = (query.date ?? '').trim();
    const date = rawDate || formatUtcDay(now);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new BadRequestException(
        'date must be a valid calendar date in YYYY-MM-DD format',
      );
    }

    const [yStr, mStr, dStr] = date.split('-');
    const year = Number.parseInt(yStr, 10);
    const month = Number.parseInt(mStr, 10);
    const day = Number.parseInt(dStr, 10);
    const parsedDate = new Date(Date.UTC(year, month - 1, day));
    if (
      Number.isNaN(parsedDate.getTime()) ||
      parsedDate.getUTCFullYear() !== year ||
      parsedDate.getUTCMonth() !== month - 1 ||
      parsedDate.getUTCDate() !== day
    ) {
      throw new BadRequestException(
        'date must be a valid calendar date in YYYY-MM-DD format',
      );
    }

    const rawStatus = (query.status ?? 'all').trim();
    if (
      rawStatus !== 'all' &&
      rawStatus !== 'zero_results' &&
      rawStatus !== 'error'
    ) {
      throw new BadRequestException(
        'status must be one of "all", "zero_results", or "error"',
      );
    }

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

    return { date, status: rawStatus, page, limit };
  }

  async getAnalytics(
    range: AnalyticsRange,
    now: Date = new Date(),
  ): Promise<AdminAnalyticsResponse> {
    if (range === 'all_time') {
      return this.getAllTimeAnalytics(now);
    }

    const { periods, windowStart, windowEndExclusive, pgFormat } =
      buildAnalyticsWindow(range, now);
    const excludedIds = this.getExcludedUserIds(false);
    const userAndClause =
      excludedIds.length > 0
        ? Prisma.sql`AND u."telegramId" NOT IN (${Prisma.join(excludedIds)})`
        : Prisma.empty;

    const [searchRows, registrationRows, distinctTotalRows] = await Promise.all(
      [
        this.prisma.$queryRaw<SearchBucketRow[]>(Prisma.sql`
          SELECT
            TO_CHAR(sl."searchedAt", ${pgFormat}) AS period,
            COUNT(*)::int AS total_searches,
            COUNT(*) FILTER (WHERE sl."status" = 'SUCCESS')::int AS successful_searches,
            COUNT(*) FILTER (WHERE sl."status" <> 'SUCCESS')::int AS failed_searches,
            COUNT(DISTINCT sl."userId")::int AS unique_searching_users,
            COUNT(DISTINCT CASE
              WHEN TO_CHAR(u."firstSeen", ${pgFormat}) = TO_CHAR(sl."searchedAt", ${pgFormat})
              THEN sl."userId"
            END)::int AS new_users_who_searched
          FROM "SearchLog" sl
          INNER JOIN "User" u ON u."id" = sl."userId"
          WHERE sl."searchedAt" >= ${windowStart}
            AND sl."searchedAt" < ${windowEndExclusive}
            ${userAndClause}
          GROUP BY period
        `),
        this.prisma.$queryRaw<RegistrationBucketRow[]>(Prisma.sql`
          SELECT
            TO_CHAR(u."firstSeen", ${pgFormat}) AS period,
            COUNT(*)::int AS new_registered_users
          FROM "User" u
          WHERE u."firstSeen" >= ${windowStart}
            AND u."firstSeen" < ${windowEndExclusive}
            ${userAndClause}
          GROUP BY period
        `),
        this.prisma.$queryRaw<DistinctWindowTotalsRow[]>(Prisma.sql`
          SELECT
            COUNT(DISTINCT sl."userId")::int AS unique_searching_users,
            COUNT(DISTINCT CASE
              WHEN u."firstSeen" >= ${windowStart} AND u."firstSeen" < ${windowEndExclusive}
              THEN sl."userId"
            END)::int AS new_users_who_searched
          FROM "SearchLog" sl
          INNER JOIN "User" u ON u."id" = sl."userId"
          WHERE sl."searchedAt" >= ${windowStart}
            AND sl."searchedAt" < ${windowEndExclusive}
            ${userAndClause}
        `),
      ],
    );

    const searchByPeriod = new Map<string, SearchBucketRow>();
    for (const row of searchRows ?? []) {
      searchByPeriod.set(row.period, row);
    }

    const regByPeriod = new Map<string, RegistrationBucketRow>();
    for (const row of registrationRows ?? []) {
      regByPeriod.set(row.period, row);
    }

    let totalSearches = 0;
    let successfulSearches = 0;
    let failedSearches = 0;
    let newRegisteredUsers = 0;

    const series: AdminAnalyticsSeriesPoint[] = periods.map((period) => {
      const sRow = searchByPeriod.get(period);
      const rRow = regByPeriod.get(period);

      const pointTotalSearches = toCount(sRow?.total_searches);
      const pointSuccessful = toCount(sRow?.successful_searches);
      const pointFailed = toCount(sRow?.failed_searches);
      const pointUniqueUsers = toCount(sRow?.unique_searching_users);
      const pointNewRegistered = toCount(rRow?.new_registered_users);
      const pointNewSearched = toCount(sRow?.new_users_who_searched);

      totalSearches += pointTotalSearches;
      successfulSearches += pointSuccessful;
      failedSearches += pointFailed;
      newRegisteredUsers += pointNewRegistered;

      return {
        period,
        total_searches: pointTotalSearches,
        successful_searches: pointSuccessful,
        failed_searches: pointFailed,
        unique_searching_users: pointUniqueUsers,
        new_registered_users: pointNewRegistered,
        new_users_who_searched: pointNewSearched,
      };
    });

    const distinctRow = distinctTotalRows?.[0];

    return {
      range,
      totals: {
        total_searches: totalSearches,
        successful_searches: successfulSearches,
        failed_searches: failedSearches,
        unique_searching_users: toCount(distinctRow?.unique_searching_users),
        new_registered_users: newRegisteredUsers,
        new_users_who_searched: toCount(distinctRow?.new_users_who_searched),
      },
      series,
    };
  }

  private async getAllTimeAnalytics(
    now: Date,
  ): Promise<AdminAnalyticsResponse> {
    const excludedIds = this.getExcludedUserIds(false);
    const userWhereClause =
      excludedIds.length > 0
        ? Prisma.sql`WHERE u."telegramId" NOT IN (${Prisma.join(excludedIds)})`
        : Prisma.empty;

    const feedbackWhere =
      excludedIds.length > 0
        ? { user: { telegramId: { notIn: excludedIds } } }
        : undefined;

    const [searchRows, registrationRows, distinctTotalRows, feedbacksCount] =
      await Promise.all([
        this.prisma.$queryRaw<SearchBucketRow[]>(Prisma.sql`
          SELECT
            TO_CHAR(sl."searchedAt", 'YYYY-MM') AS period,
            COUNT(*)::int AS total_searches,
            COUNT(*) FILTER (WHERE sl."status" = 'SUCCESS')::int AS successful_searches,
            COUNT(*) FILTER (WHERE sl."status" <> 'SUCCESS')::int AS failed_searches,
            COUNT(DISTINCT sl."userId")::int AS unique_searching_users,
            COUNT(DISTINCT CASE
              WHEN TO_CHAR(u."firstSeen", 'YYYY-MM') = TO_CHAR(sl."searchedAt", 'YYYY-MM')
              THEN sl."userId"
            END)::int AS new_users_who_searched
          FROM "SearchLog" sl
          INNER JOIN "User" u ON u."id" = sl."userId"
          ${userWhereClause}
          GROUP BY period
          ORDER BY period ASC
        `),
        this.prisma.$queryRaw<RegistrationBucketRow[]>(Prisma.sql`
          SELECT
            TO_CHAR(u."firstSeen", 'YYYY-MM') AS period,
            COUNT(*)::int AS new_registered_users
          FROM "User" u
          ${userWhereClause}
          GROUP BY period
          ORDER BY period ASC
        `),
        this.prisma.$queryRaw<DistinctWindowTotalsRow[]>(Prisma.sql`
          SELECT
            COUNT(DISTINCT sl."userId")::int AS unique_searching_users,
            COUNT(DISTINCT sl."userId")::int AS new_users_who_searched
          FROM "SearchLog" sl
          INNER JOIN "User" u ON u."id" = sl."userId"
          ${userWhereClause}
        `),
        feedbackWhere
          ? this.prisma.feedback.count({ where: feedbackWhere })
          : this.prisma.feedback.count(),
      ]);

    const searchByPeriod = new Map<string, SearchBucketRow>();
    const allObservedPeriods: string[] = [];
    for (const row of searchRows ?? []) {
      searchByPeriod.set(row.period, row);
      allObservedPeriods.push(row.period);
    }

    const regByPeriod = new Map<string, RegistrationBucketRow>();
    for (const row of registrationRows ?? []) {
      regByPeriod.set(row.period, row);
      allObservedPeriods.push(row.period);
    }

    allObservedPeriods.sort();
    const earliestPeriod = allObservedPeriods[0] ?? null;
    const periods = buildAllTimeMonthRange(earliestPeriod, now);

    let totalSearches = 0;
    let successfulSearches = 0;
    let failedSearches = 0;
    let registeredUsers = 0;

    const series: AdminAnalyticsSeriesPoint[] = periods.map((period) => {
      const sRow = searchByPeriod.get(period);
      const rRow = regByPeriod.get(period);

      const pointTotalSearches = toCount(sRow?.total_searches);
      const pointSuccessful = toCount(sRow?.successful_searches);
      const pointFailed = toCount(sRow?.failed_searches);
      const pointUniqueUsers = toCount(sRow?.unique_searching_users);
      const pointNewRegistered = toCount(rRow?.new_registered_users);
      const pointNewSearched = toCount(sRow?.new_users_who_searched);

      totalSearches += pointTotalSearches;
      successfulSearches += pointSuccessful;
      failedSearches += pointFailed;
      registeredUsers += pointNewRegistered;

      return {
        period,
        total_searches: pointTotalSearches,
        successful_searches: pointSuccessful,
        failed_searches: pointFailed,
        unique_searching_users: pointUniqueUsers,
        new_registered_users: pointNewRegistered,
        new_users_who_searched: pointNewSearched,
      };
    });

    const distinctRow = distinctTotalRows?.[0];
    const uniqueSearchingUsers = toCount(distinctRow?.unique_searching_users);

    return {
      range: 'all_time',
      totals: {
        registered_users: registeredUsers,
        new_registered_users: registeredUsers,
        total_searches: totalSearches,
        successful_searches: successfulSearches,
        failed_searches: failedSearches,
        unique_searching_users: uniqueSearchingUsers,
        new_users_who_searched: toCount(distinctRow?.new_users_who_searched),
        feedbacks_count: toCount(feedbacksCount),
      },
      series,
    };
  }

  async getFailedQueries(
    params: { days: number; limit: number },
    now: Date = new Date(),
  ): Promise<FailedQueryLogItem[]> {
    const cutoff = new Date(now.getTime() - params.days * 86_400_000);
    const excludedIds = this.getExcludedUserIds(false);
    const userAndClause =
      excludedIds.length > 0
        ? Prisma.sql`AND u."telegramId" NOT IN (${Prisma.join(excludedIds)})`
        : Prisma.empty;

    const rows = await this.prisma.$queryRaw<FailedQueryRow[]>(Prisma.sql`
      SELECT
        LOWER(TRIM(q."query")) AS query,
        COUNT(*)::int AS count,
        MAX(sl."searchedAt") AS last_seen_at,
        COUNT(*) FILTER (WHERE sl."status" = 'FAILED')::int AS failed_count,
        COUNT(*) FILTER (
          WHERE sl."status" = 'NO_RESULTS'
            OR (sl."status" <> 'FAILED' AND sl."resultCount" = 0)
        )::int AS zero_results_count
      FROM "SearchLog" sl
      INNER JOIN "Query" q ON q."id" = sl."queryId"
      INNER JOIN "User" u ON u."id" = sl."userId"
      WHERE sl."searchedAt" >= ${cutoff}
        AND (sl."status" <> 'SUCCESS' OR sl."resultCount" = 0)
        AND LENGTH(TRIM(q."query")) > 0
        ${userAndClause}
      GROUP BY LOWER(TRIM(q."query"))
      ORDER BY count DESC, last_seen_at DESC
      LIMIT ${params.limit}
    `);

    return (rows ?? []).map((row) => {
      const failedCount = toCount(row.failed_count);
      const zeroResultsCount = toCount(row.zero_results_count);
      const lastSeen =
        row.last_seen_at instanceof Date
          ? row.last_seen_at.toISOString()
          : new Date(row.last_seen_at).toISOString();

      return {
        query: row.query,
        count: toCount(row.count),
        last_seen_at: lastSeen,
        failure_type: failedCount > zeroResultsCount ? 'error' : 'zero_results',
      };
    });
  }

  async getQueryDistribution(
    excludeAdmin: boolean,
  ): Promise<QueryDistributionResponse> {
    const excludedIds = this.getExcludedUserIds(excludeAdmin);

    const whereClause =
      excludedIds.length > 0
        ? Prisma.sql`WHERE u."telegramId" NOT IN (${Prisma.join(excludedIds)})`
        : Prisma.empty;

    const rows = await this.prisma.$queryRaw<QueryDistributionRow[]>(Prisma.sql`
      WITH user_counts AS (
        SELECT
          u."id",
          COUNT(sl."id")::int AS query_count
        FROM "User" u
        LEFT JOIN "SearchLog" sl ON sl."userId" = u."id"
        ${whereClause}
        GROUP BY u."id"
      )
      SELECT
        query_count,
        COUNT(*)::int AS user_count
      FROM user_counts
      GROUP BY query_count
      ORDER BY query_count ASC
    `);

    let zeroQueryUsers = 0;
    const distribution: QueryDistributionItem[] = [];

    for (const row of rows ?? []) {
      const queryCount = toCount(row.query_count);
      const userCount = toCount(row.user_count);
      if (queryCount === 0) {
        zeroQueryUsers = userCount;
      } else if (queryCount >= 1) {
        distribution.push({
          query_count: queryCount,
          user_count: userCount,
        });
      }
    }

    distribution.sort((a, b) => a.query_count - b.query_count);

    return {
      zero_query_users: zeroQueryUsers,
      distribution,
    };
  }

  async getDailySearches(params: {
    date: string;
    status: DailySearchStatusFilter;
    page: number;
    limit: number;
  }): Promise<DailySearchesResponse> {
    const [yStr, mStr, dStr] = params.date.split('-');
    const dayStart = new Date(
      Date.UTC(
        Number.parseInt(yStr, 10),
        Number.parseInt(mStr, 10) - 1,
        Number.parseInt(dStr, 10),
      ),
    );
    const dayEndExclusive = new Date(dayStart.getTime() + 86_400_000);
    const excludedIds = this.getExcludedUserIds(false);

    const where: Prisma.SearchLogWhereInput = {
      searchedAt: {
        gte: dayStart,
        lt: dayEndExclusive,
      },
      ...(excludedIds.length > 0
        ? { user: { telegramId: { notIn: excludedIds } } }
        : {}),
    };

    if (params.status === 'error') {
      where.status = SearchStatus.FAILED;
    } else if (params.status === 'zero_results') {
      where.OR = [
        { status: SearchStatus.NO_RESULTS },
        { status: { not: SearchStatus.FAILED }, resultCount: 0 },
      ];
    }

    const [rows, total] = await Promise.all([
      this.prisma.searchLog.findMany({
        where,
        orderBy: [{ searchedAt: 'desc' }, { id: 'desc' }],
        skip: (params.page - 1) * params.limit,
        take: params.limit,
        include: {
          user: {
            select: {
              telegramId: true,
              username: true,
            },
          },
          query: {
            select: {
              query: true,
            },
          },
        },
      }),
      this.prisma.searchLog.count({ where }),
    ]);

    const items: DailySearchItem[] = (rows ?? []).map((row) => ({
      id: String(row.id),
      user_id: String(row.user?.telegramId ?? row.userId),
      username: row.user?.username ?? null,
      query: row.query?.query ?? '',
      results_count: row.resultCount,
      status: mapDailySearchStatus(row.status, row.resultCount),
      created_at:
        row.searchedAt instanceof Date
          ? row.searchedAt.toISOString()
          : new Date(row.searchedAt).toISOString(),
    }));

    return {
      date: params.date,
      total,
      page: params.page,
      limit: params.limit,
      items,
    };
  }
}

import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

export type AnalyticsRange = 'daily' | 'monthly';

export interface AdminAnalyticsMetrics {
  total_searches: number;
  successful_searches: number;
  failed_searches: number;
  unique_searching_users: number;
  new_registered_users: number;
  new_users_who_searched: number;
}

export interface AdminAnalyticsSeriesPoint extends AdminAnalyticsMetrics {
  period: string;
}

export interface AdminAnalyticsResponse {
  range: AnalyticsRange;
  totals: AdminAnalyticsMetrics;
  series: AdminAnalyticsSeriesPoint[];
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

export function buildAnalyticsWindow(
  range: AnalyticsRange,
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
  constructor(private readonly prisma: PrismaService) {}

  parseRange(rawRange?: string): AnalyticsRange {
    if (!rawRange || rawRange === 'daily') {
      return 'daily';
    }
    if (rawRange === 'monthly') {
      return 'monthly';
    }
    throw new BadRequestException(
      'Invalid range parameter. Expected "daily" or "monthly".',
    );
  }

  async getAnalytics(
    range: AnalyticsRange,
    now: Date = new Date(),
  ): Promise<AdminAnalyticsResponse> {
    const { periods, windowStart, windowEndExclusive, pgFormat } =
      buildAnalyticsWindow(range, now);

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
          GROUP BY period
        `),
        this.prisma.$queryRaw<RegistrationBucketRow[]>(Prisma.sql`
          SELECT
            TO_CHAR(u."firstSeen", ${pgFormat}) AS period,
            COUNT(*)::int AS new_registered_users
          FROM "User" u
          WHERE u."firstSeen" >= ${windowStart}
            AND u."firstSeen" < ${windowEndExclusive}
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
}

import { SearchStatus } from '@prisma/client';
import { StatsRepository } from './stats.repository';
import { StatsService } from '../../services/stats/stats.service';
import { TasksService } from '../../../tasks/tasks.service';

interface MockUser {
  id: number;
  firstSeen: Date;
}

interface MockSearchLog {
  id: number;
  userId: number;
  searchedAt: Date;
  status: SearchStatus;
}

interface MockFeedback {
  id: number;
  createdAt: Date;
}

function createInMemoryPrismaMock(data: {
  users: MockUser[];
  searchLogs: MockSearchLog[];
  feedbacks: MockFeedback[];
}) {
  const userMap = new Map(data.users.map((u) => [u.id, u]));

  const inRange = (d: Date, range?: { gte?: Date; lt?: Date }) => {
    if (!range) return true;
    if (range.gte && d < range.gte) return false;
    if (range.lt && d >= range.lt) return false;
    return true;
  };

  return {
    user: {
      count: jest.fn(
        ({
          where,
        }: { where?: { firstSeen?: { gte?: Date; lt?: Date } } } = {}) => {
          return Promise.resolve(
            data.users.filter((u) => inRange(u.firstSeen, where?.firstSeen))
              .length,
          );
        },
      ),
    },
    feedback: {
      count: jest.fn(
        ({
          where,
        }: { where?: { createdAt?: { gte?: Date; lt?: Date } } } = {}) => {
          return Promise.resolve(
            data.feedbacks.filter((f) => inRange(f.createdAt, where?.createdAt))
              .length,
          );
        },
      ),
    },
    searchLog: {
      count: jest.fn(
        ({
          where,
        }: {
          where?: {
            searchedAt?: { gte?: Date; lt?: Date };
            status?: SearchStatus;
          };
        } = {}) => {
          return Promise.resolve(
            data.searchLogs.filter(
              (log) =>
                inRange(log.searchedAt, where?.searchedAt) &&
                (!where?.status || log.status === where.status),
            ).length,
          );
        },
      ),
      groupBy: jest.fn(
        ({
          where,
        }: {
          by: string[];
          where?: {
            searchedAt?: { gte?: Date; lt?: Date };
            user?: { firstSeen?: { gte?: Date; lt?: Date } };
          };
        }) => {
          const matching = data.searchLogs.filter((log) => {
            if (!inRange(log.searchedAt, where?.searchedAt)) return false;
            if (where?.user?.firstSeen) {
              const user = userMap.get(log.userId);
              if (!user || !inRange(user.firstSeen, where.user.firstSeen)) {
                return false;
              }
            }
            return true;
          });
          const distinctUserIds = [...new Set(matching.map((m) => m.userId))];
          return Promise.resolve(distinctUserIds.map((userId) => ({ userId })));
        },
      ),
    },
  };
}

describe('Monthly analytics telemetry & reporting math', () => {
  it('computes unique_searching_users, search statuses, and guarantees new_users_who_searched <= new_registered_users', async () => {
    // Target month: January 2025 (month index 0)
    const users: MockUser[] = [
      // Returning users registered in December 2024
      { id: 1, firstSeen: new Date(2024, 11, 10, 10, 0, 0) },
      { id: 2, firstSeen: new Date(2024, 11, 20, 10, 0, 0) },
      { id: 3, firstSeen: new Date(2024, 11, 25, 10, 0, 0) },
      // New users registered in January 2025 (3 total)
      { id: 4, firstSeen: new Date(2025, 0, 1, 0, 0, 0) }, // searched
      { id: 5, firstSeen: new Date(2025, 0, 15, 12, 0, 0) }, // searched
      { id: 6, firstSeen: new Date(2025, 0, 31, 23, 59, 59, 999) }, // registered on last ms, did NOT search
      // User registered in February 2025 (outside window)
      { id: 7, firstSeen: new Date(2025, 1, 1, 0, 0, 0) },
    ];

    const searchLogs: MockSearchLog[] = [
      // Returning users searching in Jan 2025 (3 unique returning users)
      {
        id: 101,
        userId: 1,
        searchedAt: new Date(2025, 0, 2),
        status: SearchStatus.SUCCESS,
      },
      {
        id: 102,
        userId: 1,
        searchedAt: new Date(2025, 0, 3),
        status: SearchStatus.SUCCESS,
      },
      {
        id: 103,
        userId: 2,
        searchedAt: new Date(2025, 0, 5),
        status: SearchStatus.NO_RESULTS,
      },
      {
        id: 104,
        userId: 3,
        searchedAt: new Date(2025, 0, 8),
        status: SearchStatus.FAILED,
      },
      // New Jan users searching in Jan 2025 (2 of the 3 new users)
      {
        id: 105,
        userId: 4,
        searchedAt: new Date(2025, 0, 1, 0, 5, 0),
        status: SearchStatus.SUCCESS,
      },
      {
        id: 106,
        userId: 4,
        searchedAt: new Date(2025, 0, 10),
        status: SearchStatus.FAILED,
      },
      {
        id: 107,
        userId: 5,
        searchedAt: new Date(2025, 0, 31, 23, 59, 59, 999),
        status: SearchStatus.SUCCESS,
      },
      // Out-of-month searches (must be excluded)
      {
        id: 108,
        userId: 1,
        searchedAt: new Date(2024, 11, 31, 23, 59, 59),
        status: SearchStatus.SUCCESS,
      },
      {
        id: 109,
        userId: 7,
        searchedAt: new Date(2025, 1, 1, 0, 0, 0),
        status: SearchStatus.SUCCESS,
      },
    ];

    const feedbacks: MockFeedback[] = [
      { id: 1, createdAt: new Date(2025, 0, 12) },
      { id: 2, createdAt: new Date(2025, 0, 31, 23, 59, 59, 999) },
      { id: 3, createdAt: new Date(2025, 1, 1, 0, 0, 0) },
    ];

    const prismaMock = createInMemoryPrismaMock({
      users,
      searchLogs,
      feedbacks,
    });
    const repo = new StatsRepository(
      prismaMock as never,
      {} as never,
      {} as never,
    );
    const service = new StatsService(repo);

    // Explicitly pass month=0 (January) to verify the falsy-zero bug is fixed
    const report = await service.getMonthlyReport(2025, 0);

    expect(report.year).toBe(2025);
    expect(report.month).toBe(0);

    // Search counts breakdown
    expect(report.total_searches).toBe(7);
    expect(report.successful_searches).toBe(4);
    expect(report.no_result_searches).toBe(1);
    expect(report.failed_searches).toBe(2);
    expect(report.total_searches).toBe(
      report.successful_searches +
        report.no_result_searches +
        report.failed_searches,
    );

    // User metrics (previously broken!)
    expect(report.unique_searching_users).toBe(5); // users 1,2,3,4,5 (NOT 0!)
    expect(report.totalQueriesFromUniqueUsers).toBe(5);
    expect(report.new_registered_users).toBe(3); // users 4,5,6 (including last ms of month)
    expect(report.new_users_who_searched).toBe(2); // ONLY users 4,5 (<= 3!)
    expect(report.new_users_who_searched).toBeLessThanOrEqual(
      report.new_registered_users,
    );

    // Backward-compatible fields match
    expect(report.searches).toBe(7);
    expect(report.newUsers).toBe(3);
    expect(report.newUsersWhoMadeAQuery).toBe(2);
    expect(report.feedbacks).toBe(2);
  });

  it('TasksService.sendMonthlyReport targets the previous completed calendar month (including Jan -> Dec year rollover)', async () => {
    const getMonthlyReportSpy = jest.fn().mockResolvedValue({
      year: 2024,
      month: 11,
      total_searches: 10,
    });
    const sendMonthlyReportSpy = jest.fn().mockResolvedValue(undefined);

    const tasksService = new TasksService(
      { getMonthlyReport: getMonthlyReportSpy } as never,
      {} as never,
      { sendMonthlyReport: sendMonthlyReportSpy } as never,
    );

    // Cron fires on Jan 1, 2025 00:00 -> must report Dec 2024 (2024, 11)
    await tasksService.sendMonthlyReport(new Date(2025, 0, 1, 0, 0, 0));
    expect(getMonthlyReportSpy).toHaveBeenCalledWith(2024, 11);

    // Cron fires on Feb 1, 2025 00:00 -> must report Jan 2025 (2025, 0)
    await tasksService.sendMonthlyReport(new Date(2025, 1, 1, 0, 0, 0));
    expect(getMonthlyReportSpy).toHaveBeenCalledWith(2025, 0);
    expect(sendMonthlyReportSpy).toHaveBeenCalledTimes(2);
  });
});

import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BooksService } from '../books/books.service';
import { type ApiCall } from '../books/interfaces/services.type';
import {
  GOLDEN_BOOK_QUERIES,
  type GoldenQuery,
  type GoldenQueryCategory,
  selectGoldenSubset,
} from './constants/golden-queries';
import { TelegramAlertService } from './telegram-alert.service';
import { PrismaService } from '../prisma/prisma.service';

export type AdminStoreHealthStatus = 'ok' | 'degraded' | 'down';

export interface AdminStoreHealthItem {
  store_name: string;
  status: AdminStoreHealthStatus;
  last_checked_at: string;
  error_rate: number;
  avg_latency_ms: number;
  p95_latency_ms: number;
  last_error_snippet: string | null;
}

export interface AdminHealthResponse {
  checked_at: string;
  cache_hit_rate_24h: number;
  stores: AdminStoreHealthItem[];
}

export function classifyStoreStatus(
  report: StoreHealthReport,
): AdminStoreHealthStatus {
  if (report.healthy) {
    return 'ok';
  }
  const allFailed =
    report.queriesRun > 0 && report.failedQueries >= report.queriesRun;
  if (allFailed || report.totalResults === 0 || report.errorRate >= 0.8) {
    return 'down';
  }
  return 'degraded';
}

function normalizePersistedStatus(status: string): AdminStoreHealthStatus {
  if (status === 'ok' || status === 'degraded' || status === 'down') {
    return status;
  }
  return 'degraded';
}

export interface QueryProbeResult {
  query: string;
  category: GoldenQueryCategory;
  ok: boolean;
  statusCode?: number;
  resultCount: number;
  latencyMs: number;
  errorSnippet?: string;
}

export interface StoreHealthReport {
  storeName: string;
  checkedAt: string;
  queriesRun: number;
  failedQueries: number;
  errorRate: number;
  totalResults: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  statusCodes: Record<string, number>;
  hasRateLimitOrBan: boolean;
  healthy: boolean;
  alertReasons: string[];
  errorSnippet?: string;
  probes: QueryProbeResult[];
}

export interface HealthCheckRunReport {
  runId: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  queriesUsed: GoldenQuery[];
  totalStores: number;
  healthyStores: number;
  unhealthyStores: string[];
  alertsSent: number;
  stores: StoreHealthReport[];
}

export interface SmokeTestOptions {
  full?: boolean;
  sendAlerts?: boolean;
  queries?: GoldenQuery[];
  batchSize?: number;
  timeoutMs?: number;
  errorThreshold?: number;
}

function extractErrorStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const err = error as {
    status?: number;
    response?: { status?: number };
    cause?: { status?: number; response?: { status?: number } };
    message?: string;
  };
  if (typeof err.status === 'number') return err.status;
  if (typeof err.response?.status === 'number') return err.response.status;
  if (typeof err.cause?.status === 'number') return err.cause.status;
  if (typeof err.cause?.response?.status === 'number') {
    return err.cause.response.status;
  }
  if (typeof err.message === 'string') {
    const match = err.message.match(/\b(403|429|5\d{2}|4\d{2})\b/);
    if (match) return Number(match[1]);
  }
  return undefined;
}

function computePercentile(values: number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[idx]);
}

@Injectable()
export class StoreHealthService {
  private readonly logger = new Logger(StoreHealthService.name);
  private rotationSeed = 0;
  private latestReport: HealthCheckRunReport | null = null;

  constructor(
    private readonly booksService: BooksService,
    private readonly telegramAlertService: TelegramAlertService,
    @Optional() private readonly configService?: ConfigService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  private getNumberConfig(key: string, fallback: number): number {
    const raw = this.configService?.get<string>(key) ?? process.env[key];
    if (!raw) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  getLatestReport(): HealthCheckRunReport | null {
    return this.latestReport;
  }

  async getCacheHitRate24h(now: Date = new Date()): Promise<number> {
    if (!this.prisma?.searchLog?.count) {
      return 0;
    }
    const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    try {
      const [total, cacheHits] = await Promise.all([
        this.prisma.searchLog.count({
          where: { searchedAt: { gte: cutoff } },
        }),
        this.prisma.searchLog.count({
          where: {
            searchedAt: { gte: cutoff },
            servedFromCache: true,
          },
        }),
      ]);
      if (!total || total <= 0) {
        return 0;
      }
      const pct = (cacheHits / total) * 100;
      return Math.min(100, Math.max(0, Number(pct.toFixed(1))));
    } catch (error) {
      this.logger.warn(
        `[HEALTH CHECK] Failed to compute 24h cache hit rate: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 0;
    }
  }

  formatRunReportForAdmin(
    runReport: HealthCheckRunReport,
    cacheHitRate24h: number = 0,
  ): AdminHealthResponse {
    const stores: AdminStoreHealthItem[] = [...runReport.stores]
      .sort((a, b) => a.storeName.localeCompare(b.storeName))
      .map((report) => ({
        store_name: report.storeName,
        status: classifyStoreStatus(report),
        last_checked_at: report.checkedAt,
        error_rate: report.errorRate,
        avg_latency_ms: report.avgLatencyMs,
        p95_latency_ms: report.p95LatencyMs,
        last_error_snippet: report.errorSnippet
          ? report.errorSnippet.slice(0, 300)
          : null,
      }));

    return {
      checked_at: runReport.completedAt,
      cache_hit_rate_24h: cacheHitRate24h,
      stores,
    };
  }

  private async persistSnapshots(
    storeReports: StoreHealthReport[],
  ): Promise<void> {
    if (!this.prisma) return;

    try {
      await Promise.all(
        storeReports.map((report) => {
          const status = classifyStoreStatus(report);
          const lastCheckedAt = new Date(report.checkedAt);
          const lastErrorSnippet = report.errorSnippet
            ? report.errorSnippet.slice(0, 300)
            : null;

          return this.prisma!.storeHealthSnapshot.upsert({
            where: { storeName: report.storeName },
            create: {
              storeName: report.storeName,
              status,
              lastCheckedAt,
              errorRate: report.errorRate,
              avgLatencyMs: report.avgLatencyMs,
              p95LatencyMs: report.p95LatencyMs,
              lastErrorSnippet,
            },
            update: {
              status,
              lastCheckedAt,
              errorRate: report.errorRate,
              avgLatencyMs: report.avgLatencyMs,
              p95LatencyMs: report.p95LatencyMs,
              lastErrorSnippet,
            },
          });
        }),
      );
    } catch (error) {
      this.logger.warn(
        `[HEALTH CHECK] Failed to persist store health snapshots: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async getAdminHealthSummary(): Promise<AdminHealthResponse> {
    const cacheHitRate24h = await this.getCacheHitRate24h();

    if (this.prisma) {
      try {
        const snapshots = await this.prisma.storeHealthSnapshot.findMany({
          orderBy: { storeName: 'asc' },
        });

        if (snapshots.length > 0) {
          let latestMs = 0;
          const stores: AdminStoreHealthItem[] = snapshots.map((snapshot) => {
            const checkedDate =
              snapshot.lastCheckedAt instanceof Date
                ? snapshot.lastCheckedAt
                : new Date(snapshot.lastCheckedAt);
            const ms = checkedDate.getTime();
            if (ms > latestMs) {
              latestMs = ms;
            }
            const avgLatency = Math.round(Number(snapshot.avgLatencyMs ?? 0));
            const rawP95 = (snapshot as { p95LatencyMs?: number | null })
              .p95LatencyMs;
            const p95Latency =
              typeof rawP95 === 'number' && Number.isFinite(rawP95)
                ? Math.round(rawP95)
                : avgLatency;

            return {
              store_name: snapshot.storeName,
              status: normalizePersistedStatus(snapshot.status),
              last_checked_at: checkedDate.toISOString(),
              error_rate: Number(snapshot.errorRate ?? 0),
              avg_latency_ms: avgLatency,
              p95_latency_ms: p95Latency,
              last_error_snippet: snapshot.lastErrorSnippet ?? null,
            };
          });

          return {
            checked_at:
              latestMs > 0
                ? new Date(latestMs).toISOString()
                : new Date().toISOString(),
            cache_hit_rate_24h: cacheHitRate24h,
            stores,
          };
        }
      } catch (error) {
        this.logger.warn(
          `[HEALTH CHECK] Failed to read persisted store health snapshots: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (this.latestReport) {
      return this.formatRunReportForAdmin(this.latestReport, cacheHitRate24h);
    }

    return {
      checked_at: new Date().toISOString(),
      cache_hit_rate_24h: cacheHitRate24h,
      stores: [],
    };
  }

  async runAndGetAdminHealth(
    options: SmokeTestOptions = {},
  ): Promise<AdminHealthResponse> {
    const [report, cacheHitRate24h] = await Promise.all([
      this.runSmokeTest(options),
      this.getCacheHitRate24h(),
    ]);
    return this.formatRunReportForAdmin(report, cacheHitRate24h);
  }

  private async probeSingleQuery(
    apiCall: ApiCall,
    golden: GoldenQuery,
    timeoutMs: number,
  ): Promise<QueryProbeResult> {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timeout after ${timeoutMs}ms`)),
        timeoutMs,
      );
    });

    try {
      const books = await Promise.race([
        apiCall.service.search(golden.query),
        timeoutPromise,
      ]);
      const resultCount = Array.isArray(books) ? books.length : 0;
      return {
        query: golden.query,
        category: golden.category,
        ok: true,
        statusCode: 200,
        resultCount,
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      const statusCode = extractErrorStatusCode(error);
      const message = error instanceof Error ? error.message : String(error);
      return {
        query: golden.query,
        category: golden.category,
        ok: false,
        statusCode,
        resultCount: 0,
        latencyMs: Date.now() - started,
        errorSnippet: message.slice(0, 240),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async checkSingleStore(
    apiCall: ApiCall,
    queries: GoldenQuery[],
    timeoutMs: number,
    errorThreshold: number,
  ): Promise<StoreHealthReport> {
    const probes: QueryProbeResult[] = [];
    // Execute sequentially per store so we do not burst-flood a single provider
    for (const golden of queries) {
      const probe = await this.probeSingleQuery(apiCall, golden, timeoutMs);
      probes.push(probe);
    }

    const queriesRun = probes.length;
    const failedQueries = probes.filter((p) => !p.ok).length;
    const errorRate = queriesRun > 0 ? failedQueries / queriesRun : 0;
    const totalResults = probes.reduce((sum, p) => sum + p.resultCount, 0);
    const latencies = probes.map((p) => p.latencyMs);
    const avgLatencyMs =
      latencies.length > 0
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : 0;
    const p95LatencyMs = computePercentile(latencies, 95);

    const statusCodes: Record<string, number> = {};
    for (const probe of probes) {
      const key = probe.statusCode ? String(probe.statusCode) : 'ERR';
      statusCodes[key] = (statusCodes[key] || 0) + 1;
    }

    const hasRateLimitOrBan = probes.some(
      (p) => p.statusCode === 403 || p.statusCode === 429,
    );

    const alertReasons: string[] = [];
    if (totalResults === 0) {
      alertReasons.push(`0 results across all ${queriesRun} test queries`);
    }
    if (errorRate > errorThreshold) {
      alertReasons.push(
        `error rate ${(errorRate * 100).toFixed(0)}% exceeded threshold ${(errorThreshold * 100).toFixed(0)}%`,
      );
    }
    if (hasRateLimitOrBan) {
      alertReasons.push('HTTP 403/429 ban or rate-limit detected');
    }

    const firstError = probes.find((p) => !p.ok)?.errorSnippet;
    const healthy = alertReasons.length === 0;

    return {
      storeName: apiCall.name,
      checkedAt: new Date().toISOString(),
      queriesRun,
      failedQueries,
      errorRate: Number(errorRate.toFixed(4)),
      totalResults,
      avgLatencyMs,
      p95LatencyMs,
      statusCodes,
      hasRateLimitOrBan,
      healthy,
      alertReasons,
      errorSnippet: firstError,
      probes,
    };
  }

  async runSmokeTest(
    options: SmokeTestOptions = {},
  ): Promise<HealthCheckRunReport> {
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const runId = `health-${startedAtMs}`;

    const batchSize =
      options.batchSize ?? this.getNumberConfig('HEALTH_CHECK_BATCH_SIZE', 5);
    const timeoutMs =
      options.timeoutMs ??
      this.getNumberConfig('HEALTH_CHECK_TIMEOUT_MS', 5000);
    const errorThreshold =
      options.errorThreshold ??
      this.getNumberConfig('HEALTH_CHECK_ERROR_THRESHOLD', 0.3);
    const sendAlerts = options.sendAlerts !== false;

    const queriesUsed: GoldenQuery[] = options.queries
      ? options.queries
      : options.full
        ? [...GOLDEN_BOOK_QUERIES]
        : selectGoldenSubset(batchSize, this.rotationSeed++);

    const apiCalls = this.booksService.getApiCalls();
    this.logger.log(
      `[HEALTH CHECK START] runId=${runId} stores=${apiCalls.length} queries=${queriesUsed.length}`,
    );

    const storeReports = await Promise.all(
      apiCalls.map((apiCall) =>
        this.checkSingleStore(apiCall, queriesUsed, timeoutMs, errorThreshold),
      ),
    );

    let alertsSent = 0;
    for (const report of storeReports) {
      const logLine =
        `[HEALTH CHECK] store="${report.storeName}" healthy=${report.healthy} ` +
        `results=${report.totalResults} errors=${report.failedQueries}/${report.queriesRun} ` +
        `avgLatency=${report.avgLatencyMs}ms p95=${report.p95LatencyMs}ms ` +
        `statuses=${JSON.stringify(report.statusCodes)}`;

      if (report.healthy) {
        this.logger.log(logLine);
      } else {
        this.logger.warn(
          `${logLine} reasons="${report.alertReasons.join('; ')}"`,
        );
        if (sendAlerts) {
          const sent = await this.telegramAlertService.sendStoreHealthAlert({
            storeName: report.storeName,
            timestamp: report.checkedAt,
            errorRate: report.errorRate,
            failedQueries: report.failedQueries,
            queriesRun: report.queriesRun,
            totalResults: report.totalResults,
            avgLatencyMs: report.avgLatencyMs,
            statusCodes: report.statusCodes,
            reasons: report.alertReasons,
            errorSnippet: report.errorSnippet,
          });
          if (sent) alertsSent += 1;
        }
      }
    }

    const completedAtMs = Date.now();
    const unhealthyStores = storeReports
      .filter((r) => !r.healthy)
      .map((r) => r.storeName);

    const runReport: HealthCheckRunReport = {
      runId,
      startedAt,
      completedAt: new Date(completedAtMs).toISOString(),
      durationMs: completedAtMs - startedAtMs,
      queriesUsed,
      totalStores: storeReports.length,
      healthyStores: storeReports.length - unhealthyStores.length,
      unhealthyStores,
      alertsSent,
      stores: storeReports,
    };

    this.latestReport = runReport;
    await this.persistSnapshots(storeReports);
    this.logger.log(
      `[HEALTH CHECK DONE] runId=${runId} healthy=${runReport.healthyStores}/${runReport.totalStores} alertsSent=${alertsSent} duration=${runReport.durationMs}ms`,
    );

    return runReport;
  }
}

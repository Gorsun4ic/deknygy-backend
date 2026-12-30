import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { firstValueFrom } from 'rxjs';
import { PrismaService } from '../../prisma/prisma.service';

export type BroadcastSegment = 'admin_test' | 'multi_query_users' | 'all_users';

export type BroadcastParseMode = 'HTML' | 'MarkdownV2';

export type BroadcastJobStatus = 'queued' | 'running' | 'completed' | 'failed';

export interface BroadcastPreviewResponse {
  segment: BroadcastSegment;
  recipient_count: number;
  dry_run_mode: boolean;
}

export interface BroadcastSendAcceptedResponse {
  job_id: string;
  status: 'queued';
  total: number;
  dry_run: boolean;
}

export interface BroadcastJobResponse {
  job_id: string;
  segment: BroadcastSegment;
  message_text: string;
  parse_mode: BroadcastParseMode;
  status: BroadcastJobStatus;
  total: number;
  sent: number;
  failed: number;
  blocked_by_user: number;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  dry_run: boolean;
}

export interface BroadcastJobListResponse {
  jobs: BroadcastJobResponse[];
}

export interface BroadcastHistoryItem {
  id: string;
  segment: BroadcastSegment;
  message_text: string;
  status: BroadcastJobStatus;
  total: number;
  sent: number;
  failed: number;
  blocked_by_user: number;
  started_at: string;
  finished_at: string | null;
}

export interface BroadcastHistoryResponse {
  total: number;
  page: number;
  limit: number;
  items: BroadcastHistoryItem[];
}

interface TelegramErrorShape {
  response?: {
    status?: number;
    data?: {
      description?: string;
      error_code?: number;
      parameters?: {
        retry_after?: number;
      };
    };
  };
  status?: number;
  message?: string;
}

interface BroadcastJobRow {
  id: string;
  segment: string;
  messageText: string;
  parseMode: string;
  status: string;
  total: number;
  sent: number;
  failed: number;
  blockedByUser: number;
  errorMessage: string | null;
  dryRun: boolean;
  startedAt: Date | string | null;
  finishedAt: Date | string | null;
  createdAt: Date | string;
}

const VALID_SEGMENTS: ReadonlySet<string> = new Set<BroadcastSegment>([
  'admin_test',
  'multi_query_users',
  'all_users',
]);

const VALID_PARSE_MODES: ReadonlySet<string> = new Set<BroadcastParseMode>([
  'HTML',
  'MarkdownV2',
]);

const DEFAULT_PACE_MS = 45; // ~22.2 msg/sec (within 20-25 msg/sec target)
const MAX_429_RETRIES = 3;
const MAX_RETRY_AFTER_SEC = 60;
const MAX_TELEGRAM_MESSAGE_LENGTH = 4096;
const PROGRESS_PERSIST_INTERVAL = 20;
const MAX_CACHED_JOBS = 100;

function sanitizeErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unknown broadcast error';
  return raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot***:***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function normalizeSegment(value: string): BroadcastSegment {
  if (
    value === 'admin_test' ||
    value === 'multi_query_users' ||
    value === 'all_users'
  ) {
    return value;
  }
  return 'all_users';
}

function normalizeParseMode(value: string): BroadcastParseMode {
  return value === 'MarkdownV2' ? 'MarkdownV2' : 'HTML';
}

function normalizeStatus(value: string): BroadcastJobStatus {
  if (
    value === 'queued' ||
    value === 'running' ||
    value === 'completed' ||
    value === 'failed'
  ) {
    return value;
  }
  return 'failed';
}

function mapJobRowToResponse(row: BroadcastJobRow): BroadcastJobResponse {
  return {
    job_id: row.id,
    segment: normalizeSegment(row.segment),
    message_text: row.messageText,
    parse_mode: normalizeParseMode(row.parseMode),
    status: normalizeStatus(row.status),
    total: row.total,
    sent: row.sent,
    failed: row.failed,
    blocked_by_user: row.blockedByUser,
    error_message: row.errorMessage ?? null,
    started_at: toIsoOrNull(row.startedAt),
    finished_at: toIsoOrNull(row.finishedAt),
    created_at: toIsoOrNull(row.createdAt) ?? new Date().toISOString(),
    dry_run: Boolean(row.dryRun),
  };
}

export function parseAdminChatIds(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();

  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return Array.from(
          new Set(
            parsed.map((id) => String(id).trim()).filter((id) => id.length > 0),
          ),
        );
      }
    } catch {
      // Fall back to delimiter parsing below
    }
  }

  return Array.from(
    new Set(
      trimmed
        .replace(/^\[|\]$/g, '')
        .split(/[\s,;]+/)
        .map((id) => id.replace(/^["']|["']$/g, '').trim())
        .filter((id) => id.length > 0),
    ),
  );
}

@Injectable()
export class AdminBroadcastService {
  private readonly logger = new Logger(AdminBroadcastService.name);
  private readonly jobsCache = new Map<string, BroadcastJobResponse>();
  private readonly runningPromises = new Map<string, Promise<void>>();
  private paceMs = DEFAULT_PACE_MS;
  private sleepFn: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  constructor(
    private readonly prisma: PrismaService,
    private readonly httpService: HttpService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  /**
   * Test hook to override inter-message pacing and sleep implementation.
   */
  configureTimingForTests(options: {
    paceMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
  }): void {
    if (typeof options.paceMs === 'number' && options.paceMs >= 0) {
      this.paceMs = options.paceMs;
    }
    if (options.sleepFn) {
      this.sleepFn = options.sleepFn;
    }
  }

  /**
   * Test hook to await completion of an enqueued background broadcast job.
   */
  async waitForJob(jobId: string): Promise<void> {
    const promise = this.runningPromises.get(jobId);
    if (promise) {
      await promise;
    }
  }

  private getEnv(key: string): string | undefined {
    return this.configService?.get<string>(key) ?? process.env[key];
  }

  private getBotToken(): string {
    return (
      this.getEnv('BOT_TOKEN') ||
      this.getEnv('TELEGRAM_BOT_TOKEN') ||
      ''
    ).trim();
  }

  isDryRunMode(): boolean {
    const explicitDryRun = (this.getEnv('BROADCAST_DRY_RUN') || '')
      .trim()
      .toLowerCase();
    if (explicitDryRun === 'true' || explicitDryRun === '1') {
      return true;
    }
    return this.getBotToken().length === 0;
  }

  validateSegment(rawSegment: unknown): BroadcastSegment {
    if (typeof rawSegment !== 'string' || !VALID_SEGMENTS.has(rawSegment)) {
      throw new BadRequestException(
        'Invalid segment. Expected "admin_test", "multi_query_users", or "all_users".',
      );
    }
    return rawSegment as BroadcastSegment;
  }

  validateParseMode(rawParseMode: unknown): BroadcastParseMode {
    if (rawParseMode === undefined || rawParseMode === null) {
      return 'HTML';
    }
    if (
      typeof rawParseMode !== 'string' ||
      !VALID_PARSE_MODES.has(rawParseMode)
    ) {
      throw new BadRequestException(
        'Invalid parse_mode. Expected "HTML" or "MarkdownV2".',
      );
    }
    return rawParseMode as BroadcastParseMode;
  }

  validateMessageText(rawText: unknown): string {
    if (typeof rawText !== 'string') {
      throw new BadRequestException('message_text must be a non-empty string');
    }
    const trimmed = rawText.trim();
    if (trimmed.length === 0) {
      throw new BadRequestException('message_text cannot be empty');
    }
    if (trimmed.length > MAX_TELEGRAM_MESSAGE_LENGTH) {
      throw new BadRequestException(
        `message_text exceeds Telegram limit of ${MAX_TELEGRAM_MESSAGE_LENGTH} characters`,
      );
    }
    return trimmed;
  }

  async resolveRecipients(segment: BroadcastSegment): Promise<string[]> {
    if (segment === 'admin_test') {
      const rawAdminIds =
        this.getEnv('ADMIN_IDS') ||
        this.getEnv('ADMIN_ID') ||
        this.getEnv('ADMIN_CHAT_ID') ||
        '';
      return parseAdminChatIds(rawAdminIds);
    }

    if (segment === 'multi_query_users') {
      const groups = await this.prisma.searchLog.groupBy({
        by: ['userId'],
        _count: { id: true },
        having: {
          id: {
            _count: {
              gt: 1,
            },
          },
        },
      });
      const userIds = groups
        .filter((g) => (g._count?.id ?? 0) > 1)
        .map((g) => g.userId);
      if (userIds.length === 0) {
        return [];
      }
      const users = await this.prisma.user.findMany({
        where: { id: { in: userIds } },
        select: { telegramId: true },
      });
      return Array.from(new Set(users.map((u) => String(u.telegramId))));
    }

    const users = await this.prisma.user.findMany({
      select: { telegramId: true },
    });
    return Array.from(new Set(users.map((u) => String(u.telegramId))));
  }

  async preview(rawSegment: unknown): Promise<BroadcastPreviewResponse> {
    const segment = this.validateSegment(rawSegment);
    const recipients = await this.resolveRecipients(segment);

    return {
      segment,
      recipient_count: recipients.length,
      dry_run_mode: this.isDryRunMode(),
    };
  }

  private cacheJob(job: BroadcastJobResponse): void {
    this.jobsCache.set(job.job_id, job);
    if (this.jobsCache.size > MAX_CACHED_JOBS) {
      const oldest = this.jobsCache.keys().next();
      if (!oldest.done) {
        this.jobsCache.delete(oldest.value);
      }
    }
  }

  private async persistJobUpdate(job: BroadcastJobResponse): Promise<void> {
    try {
      await this.prisma.broadcastJob.update({
        where: { id: job.job_id },
        data: {
          status: job.status,
          sent: job.sent,
          failed: job.failed,
          blockedByUser: job.blocked_by_user,
          errorMessage: job.error_message,
          startedAt: job.started_at ? new Date(job.started_at) : null,
          finishedAt: job.finished_at ? new Date(job.finished_at) : null,
        },
      });
    } catch (error) {
      this.logger.warn(
        `[Broadcast ${job.job_id}] Failed to persist job progress: ${sanitizeErrorMessage(error)}`,
      );
    }
  }

  async enqueueBroadcast(input: {
    segment?: unknown;
    message_text?: unknown;
    parse_mode?: unknown;
  }): Promise<BroadcastSendAcceptedResponse> {
    const segment = this.validateSegment(input.segment);
    const messageText = this.validateMessageText(input.message_text);
    const parseMode = this.validateParseMode(input.parse_mode);

    const recipients = await this.resolveRecipients(segment);
    const dryRun = this.isDryRunMode();
    const jobId = randomUUID();
    const createdAt = new Date();

    const job: BroadcastJobResponse = {
      job_id: jobId,
      segment,
      message_text: messageText,
      parse_mode: parseMode,
      status: 'queued',
      total: recipients.length,
      sent: 0,
      failed: 0,
      blocked_by_user: 0,
      error_message: null,
      started_at: null,
      finished_at: null,
      created_at: createdAt.toISOString(),
      dry_run: dryRun,
    };

    await this.prisma.broadcastJob.create({
      data: {
        id: jobId,
        segment,
        messageText,
        parseMode,
        status: 'queued',
        total: recipients.length,
        sent: 0,
        failed: 0,
        blockedByUser: 0,
        errorMessage: null,
        dryRun,
        startedAt: null,
        finishedAt: null,
        createdAt,
      },
    });

    this.cacheJob(job);

    const executionPromise = new Promise<void>((resolve) => {
      setImmediate(() => {
        this.processJob(job, recipients)
          .catch((error) => {
            this.logger.error(
              `[Broadcast ${jobId}] Unexpected worker error: ${sanitizeErrorMessage(error)}`,
            );
          })
          .finally(() => {
            this.runningPromises.delete(jobId);
            resolve();
          });
      });
    });

    this.runningPromises.set(jobId, executionPromise);

    return {
      job_id: jobId,
      status: 'queued',
      total: recipients.length,
      dry_run: dryRun,
    };
  }

  private async sendSingleTelegramMessage(
    botToken: string,
    chatId: string,
    messageText: string,
    parseMode: BroadcastParseMode,
  ): Promise<'sent' | 'blocked' | 'failed'> {
    const endpoint = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;

    for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt += 1) {
      try {
        await firstValueFrom(
          this.httpService.post(
            endpoint,
            {
              chat_id: chatId,
              text: messageText,
              parse_mode: parseMode,
              disable_web_page_preview: true,
            },
            { timeout: 10_000 },
          ),
        );
        return 'sent';
      } catch (error: unknown) {
        const err = error as TelegramErrorShape;
        const status =
          err?.response?.status ??
          err?.response?.data?.error_code ??
          err?.status;

        if (status === 403) {
          return 'blocked';
        }

        if (status === 429 && attempt < MAX_429_RETRIES) {
          const rawRetryAfter = err?.response?.data?.parameters?.retry_after;
          const retryAfterSec =
            typeof rawRetryAfter === 'number' &&
            Number.isFinite(rawRetryAfter) &&
            rawRetryAfter > 0
              ? Math.min(rawRetryAfter, MAX_RETRY_AFTER_SEC)
              : 1;
          this.logger.warn(
            `[Broadcast] Telegram 429 for chat ${chatId}, backing off ${retryAfterSec}s (attempt ${attempt + 1}/${MAX_429_RETRIES})`,
          );
          await this.sleepFn(retryAfterSec * 1000);
          continue;
        }

        this.logger.warn(
          `[Broadcast] Failed to deliver to chat ${chatId} (status=${status ?? 'ERR'}): ${sanitizeErrorMessage(error)}`,
        );
        return 'failed';
      }
    }

    return 'failed';
  }

  private async processJob(
    job: BroadcastJobResponse,
    recipients: string[],
  ): Promise<void> {
    job.status = 'running';
    job.started_at = new Date().toISOString();
    this.cacheJob(job);
    await this.persistJobUpdate(job);

    const botToken = this.getBotToken();
    let lastDispatchAt = 0;

    try {
      for (let i = 0; i < recipients.length; i += 1) {
        const chatId = recipients[i];

        if (i > 0 && this.paceMs > 0) {
          const elapsed = Date.now() - lastDispatchAt;
          if (elapsed < this.paceMs) {
            await this.sleepFn(this.paceMs - elapsed);
          }
        }
        lastDispatchAt = Date.now();

        if (job.dry_run) {
          job.sent += 1;
        } else {
          const outcome = await this.sendSingleTelegramMessage(
            botToken,
            chatId,
            job.message_text,
            job.parse_mode,
          );
          if (outcome === 'sent') {
            job.sent += 1;
          } else if (outcome === 'blocked') {
            job.blocked_by_user += 1;
          } else {
            job.failed += 1;
          }
        }

        const processed = job.sent + job.failed + job.blocked_by_user;
        if (processed % PROGRESS_PERSIST_INTERVAL === 0) {
          await this.persistJobUpdate(job);
        }
      }

      job.status = 'completed';
      job.finished_at = new Date().toISOString();
      this.cacheJob(job);
      await this.persistJobUpdate(job);
    } catch (error) {
      job.status = 'failed';
      job.error_message = sanitizeErrorMessage(error);
      job.finished_at = new Date().toISOString();
      this.cacheJob(job);
      await this.persistJobUpdate(job);
    }
  }

  async getJob(jobId: string): Promise<BroadcastJobResponse> {
    const trimmed = (jobId || '').trim();
    if (!trimmed || trimmed.length > 128) {
      throw new BadRequestException('Invalid job_id');
    }

    const cached = this.jobsCache.get(trimmed);
    if (cached) {
      return { ...cached };
    }

    const row = await this.prisma.broadcastJob.findUnique({
      where: { id: trimmed },
    });
    if (!row) {
      throw new NotFoundException(`Broadcast job ${trimmed} not found`);
    }

    return mapJobRowToResponse(row);
  }

  async listJobs(): Promise<BroadcastJobListResponse> {
    const rows = await this.prisma.broadcastJob.findMany({
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    const jobs = rows.map((row) => {
      const live = this.jobsCache.get(row.id);
      return live ? { ...live } : mapJobRowToResponse(row);
    });

    return { jobs };
  }

  parseHistoryQuery(query: { page?: string; limit?: string }): {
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

  async getHistory(params: {
    page: number;
    limit: number;
  }): Promise<BroadcastHistoryResponse> {
    const { page, limit } = params;

    const [rows, total] = await Promise.all([
      this.prisma.broadcastJob.findMany({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.broadcastJob.count(),
    ]);

    const items: BroadcastHistoryItem[] = (rows ?? []).map((row) => {
      const live = this.jobsCache.get(row.id);
      const mapped = live ? live : mapJobRowToResponse(row);
      return {
        id: mapped.job_id,
        segment: mapped.segment,
        message_text: mapped.message_text,
        status: mapped.status,
        total: mapped.total,
        sent: mapped.sent,
        failed: mapped.failed,
        blocked_by_user: mapped.blocked_by_user,
        started_at: mapped.started_at ?? mapped.created_at,
        finished_at: mapped.finished_at,
      };
    });

    return {
      total,
      page,
      limit,
      items,
    };
  }
}

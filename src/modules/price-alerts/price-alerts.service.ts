import { randomUUID } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import {
  AdminCatalogService,
  type CatalogBookOffer,
} from '../admin/services/admin-catalog.service';
import { type FormatType } from '../common/interfaces/api/book.info';
import {
  canonicalizeOfferUrl,
  classifyOfferFormat,
  resolveFormatConflict,
  type CanonicalOfferFormat,
} from '../books/utils/offer-format.util';
import {
  ALERT_COOLDOWN_MS,
  DEFAULT_DELAY_BETWEEN_BOOKS_MS,
  DEFAULT_MAX_TRACKED_BOOKS_PER_USER,
  DEFAULT_PENDING_ALERTS_LIMIT,
  DEFAULT_PRICE_CHECK_CRON,
  DEFAULT_PRICE_MAX_VALID,
  DEFAULT_SIMULATED_STORE_NAME,
  DEFAULT_SIMULATED_STORE_URL,
  MAX_PENDING_ALERTS_LIMIT,
  MIN_ABSOLUTE_PRICE_DROP_UAH,
  MIN_PERCENT_PRICE_DROP,
  PRICE_CHECK_LOCK_KEY,
  PRICE_CHECK_LOCK_TTL_SECONDS,
  type AdminAlertsStatsResponse,
  type AlertDeliveryUpdateStatus,
  type AlertStatus,
  type CreateWatchInput,
  type DeactivateUserWatchesResponse,
  type DeleteAlertLogsResponse,
  type DeleteWatchResponse,
  type PendingAlertItemResponse,
  type PriceCheckCycleOptions,
  type PriceCheckRunResponse,
  type PriceCheckRunStatus,
  type SimulateAlertInput,
  type SimulateAlertResponse,
  type UpdateAlertStatusInput,
  type UpdateAlertStatusResponse,
  type ValidInStockOffer,
  type WatchAlertRuleEvaluation,
  type WatchGetListItemResponse,
  type WatchListItemResponse,
  type WatchType,
} from './price-alerts.types';

const MAX_ID_LENGTH = 128;
const MAX_ERROR_MESSAGE_LENGTH = 500;
const MAX_STORE_NAME_LENGTH = 128;
const MAX_STORE_URL_LENGTH = 2048;
const VALID_WATCH_TYPES = new Set<WatchType>(['price_drop', 'back_in_stock']);
const VALID_UPDATE_STATUSES = new Set<AlertDeliveryUpdateStatus>([
  'sent',
  'blocked',
  'failed',
]);

export interface WatchRuleCandidate {
  watchType: string;
  lastSeenPrice: number | null;
  targetPrice: number | null;
  lastNotifiedAt: Date | null;
}

export interface OfferCandidateLike {
  price: number;
  in_stock: boolean;
  store_name: string;
  url: string;
  title?: string | null;
  format?: FormatType | string | null;
}

/**
 * Selects the lowest valid in-stock offer (strictly price > 0 and price < maxValidPrice)
 * using the paper-first rule:
 * - Classifies every offer's format deterministically and resolves duplicate canonical URLs
 *   (e.g. Yakaboo www./ua/ paper vs ebook -> 'ebook' wins).
 * - Prefers valid in-stock 'paper' offers; only falls back to 'ebook'/'audio' when
 *   zero valid in-stock 'paper' offers exist.
 * Returns null if no valid in-stock offers exist.
 */
export function selectLowestValidInStockOffer(
  offers: OfferCandidateLike[],
  maxValidPrice: number = DEFAULT_PRICE_MAX_VALID,
): ValidInStockOffer | null {
  if (!offers || offers.length === 0) {
    return null;
  }

  // First pass: resolve canonical format per canonical URL across all offers so a
  // misclassified duplicate (e.g., www.yakaboo.ua/ua/... as paper vs yakaboo.ua/... as ebook)
  // can never bypass the paper-first guard.
  const resolvedFormatByCanonUrl = new Map<string, CanonicalOfferFormat>();
  for (const offer of offers) {
    if (!offer) continue;
    const storeUrl = typeof offer.url === 'string' ? offer.url.trim() : '';
    if (!storeUrl) continue;
    const canonUrl =
      canonicalizeOfferUrl(storeUrl) || storeUrl.toLowerCase();
    const classified = classifyOfferFormat({
      title: offer.title,
      url: storeUrl,
      format: offer.format,
    });
    const existing = resolvedFormatByCanonUrl.get(canonUrl);
    resolvedFormatByCanonUrl.set(
      canonUrl,
      existing ? resolveFormatConflict(existing, classified) : classified,
    );
  }

  let lowestPaper: ValidInStockOffer | null = null;
  let lowestNonPaper: ValidInStockOffer | null = null;

  for (const offer of offers) {
    if (!offer || !offer.in_stock) {
      continue;
    }
    if (
      typeof offer.price !== 'number' ||
      !Number.isFinite(offer.price) ||
      offer.price <= 0 ||
      offer.price >= maxValidPrice
    ) {
      continue;
    }
    const storeUrl = typeof offer.url === 'string' ? offer.url.trim() : '';
    const storeName =
      typeof offer.store_name === 'string' && offer.store_name.trim()
        ? offer.store_name.trim()
        : 'Unknown';

    if (!storeUrl) {
      continue;
    }

    const canonUrl =
      canonicalizeOfferUrl(storeUrl) || storeUrl.toLowerCase();
    const resolvedFormat =
      resolvedFormatByCanonUrl.get(canonUrl) ??
      classifyOfferFormat({
        title: offer.title,
        url: storeUrl,
        format: offer.format,
      });

    const candidate: ValidInStockOffer = {
      price: offer.price,
      store_name: storeName,
      store_url: storeUrl,
    };

    if (resolvedFormat === 'paper') {
      if (!lowestPaper || candidate.price < lowestPaper.price) {
        lowestPaper = candidate;
      }
    } else if (!lowestNonPaper || candidate.price < lowestNonPaper.price) {
      lowestNonPaper = candidate;
    }
  }

  return lowestPaper ?? lowestNonPaper;
}

export function isMeaningfulPriceDrop(
  lastSeenPrice: number,
  newPrice: number,
  targetPrice: number | null,
): boolean {
  if (
    !Number.isFinite(lastSeenPrice) ||
    !Number.isFinite(newPrice) ||
    lastSeenPrice <= 0 ||
    newPrice <= 0 ||
    newPrice >= lastSeenPrice
  ) {
    return false;
  }

  if (
    targetPrice !== null &&
    Number.isFinite(targetPrice) &&
    targetPrice > 0 &&
    newPrice <= targetPrice
  ) {
    return true;
  }

  const absoluteDrop = lastSeenPrice - newPrice;
  const percentDrop = (absoluteDrop / lastSeenPrice) * 100;

  return (
    absoluteDrop >= MIN_ABSOLUTE_PRICE_DROP_UAH &&
    percentDrop >= MIN_PERCENT_PRICE_DROP
  );
}

export function isWithinCooldown(
  lastNotifiedAt: Date | null | undefined,
  now: Date,
  cooldownMs: number = ALERT_COOLDOWN_MS,
): boolean {
  if (!lastNotifiedAt) {
    return false;
  }
  const notifiedMs =
    lastNotifiedAt instanceof Date
      ? lastNotifiedAt.getTime()
      : new Date(lastNotifiedAt).getTime();
  if (Number.isNaN(notifiedMs)) {
    return false;
  }
  return now.getTime() - notifiedMs < cooldownMs;
}

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Shared production rule evaluation used by both the scheduled price-check job
 * and the admin simulation endpoint. Pure function with zero DB side effects.
 */
export function evaluateWatchAlertRule(
  watch: WatchRuleCandidate,
  candidatePrice: number,
  now: Date,
  maxValidPrice: number = DEFAULT_PRICE_MAX_VALID,
): WatchAlertRuleEvaluation {
  const cooldownOk = !isWithinCooldown(watch.lastNotifiedAt, now);

  if (
    typeof candidatePrice !== 'number' ||
    !Number.isFinite(candidatePrice) ||
    candidatePrice <= 0 ||
    candidatePrice >= maxValidPrice
  ) {
    return {
      would_trigger: false,
      reason: 'invalid_price_range',
      old_price: watch.watchType === 'price_drop' ? watch.lastSeenPrice : null,
      new_price: candidatePrice,
      drop_amount: null,
      drop_percent: null,
      cooldown_ok: cooldownOk,
    };
  }

  if (watch.watchType === 'back_in_stock') {
    return {
      would_trigger: true,
      reason: 'back_in_stock_available',
      old_price: null,
      new_price: candidatePrice,
      drop_amount: null,
      drop_percent: null,
      cooldown_ok: cooldownOk,
    };
  }

  if (watch.watchType !== 'price_drop') {
    return {
      would_trigger: false,
      reason: 'unsupported_watch_type',
      old_price: watch.lastSeenPrice,
      new_price: candidatePrice,
      drop_amount: null,
      drop_percent: null,
      cooldown_ok: cooldownOk,
    };
  }

  if (
    watch.lastSeenPrice === null ||
    !Number.isFinite(watch.lastSeenPrice) ||
    watch.lastSeenPrice <= 0
  ) {
    return {
      would_trigger: false,
      reason: 'missing_baseline_price',
      old_price: null,
      new_price: candidatePrice,
      drop_amount: null,
      drop_percent: null,
      cooldown_ok: cooldownOk,
    };
  }

  const rawDropAmount = watch.lastSeenPrice - candidatePrice;
  const rawDropPercent = (rawDropAmount / watch.lastSeenPrice) * 100;
  const dropAmount = roundTwoDecimals(rawDropAmount);
  const dropPercent = roundTwoDecimals(rawDropPercent);

  if (candidatePrice >= watch.lastSeenPrice) {
    return {
      would_trigger: false,
      reason: 'price_not_lower',
      old_price: watch.lastSeenPrice,
      new_price: candidatePrice,
      drop_amount: dropAmount,
      drop_percent: dropPercent,
      cooldown_ok: cooldownOk,
    };
  }

  if (
    !isMeaningfulPriceDrop(
      watch.lastSeenPrice,
      candidatePrice,
      watch.targetPrice,
    )
  ) {
    return {
      would_trigger: false,
      reason: 'below_drop_threshold',
      old_price: watch.lastSeenPrice,
      new_price: candidatePrice,
      drop_amount: dropAmount,
      drop_percent: dropPercent,
      cooldown_ok: cooldownOk,
    };
  }

  if (!cooldownOk) {
    return {
      would_trigger: false,
      reason: 'cooldown_active',
      old_price: watch.lastSeenPrice,
      new_price: candidatePrice,
      drop_amount: dropAmount,
      drop_percent: dropPercent,
      cooldown_ok: false,
    };
  }

  const meetsStandardThreshold =
    rawDropAmount >= MIN_ABSOLUTE_PRICE_DROP_UAH &&
    rawDropPercent >= MIN_PERCENT_PRICE_DROP;

  return {
    would_trigger: true,
    reason: meetsStandardThreshold
      ? 'price_drop_threshold_met'
      : 'target_price_met',
    old_price: watch.lastSeenPrice,
    new_price: candidatePrice,
    drop_amount: dropAmount,
    drop_percent: dropPercent,
    cooldown_ok: true,
  };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class PriceAlertsService {
  private readonly logger = new Logger(PriceAlertsService.name);
  private isCheckRunning = false;
  private lastRunAt: string | null = null;
  private lastRunStatus: PriceCheckRunStatus = 'never';

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    @Optional() private readonly adminCatalogService?: AdminCatalogService,
    @Optional() private readonly redisService?: RedisService,
  ) {}

  getMaxTrackedBooksPerUser(): number {
    const raw =
      this.configService.get<string>('MAX_TRACKED_BOOKS_PER_USER') ??
      process.env.MAX_TRACKED_BOOKS_PER_USER;
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      const parsed = Number(raw);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
    return DEFAULT_MAX_TRACKED_BOOKS_PER_USER;
  }

  getPriceMaxValid(): number {
    const raw =
      this.configService.get<string>('CATALOG_PRICE_OUTLIER_MAX') ??
      process.env.CATALOG_PRICE_OUTLIER_MAX;
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
    return DEFAULT_PRICE_MAX_VALID;
  }

  getDelayBetweenBooksMs(): number {
    const raw =
      this.configService.get<string>('PRICE_CHECK_DELAY_MS') ??
      process.env.PRICE_CHECK_DELAY_MS;
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
    return DEFAULT_DELAY_BETWEEN_BOOKS_MS;
  }

  isCronEnabled(): boolean {
    const raw =
      this.configService.get<string>('ENABLE_PRICE_ALERTS_CRON') ??
      process.env.ENABLE_PRICE_ALERTS_CRON;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      return true;
    }
    return String(raw).trim().toLowerCase() !== 'false';
  }

  parseRequiredStringId(raw: unknown, fieldName: string): string {
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      throw new BadRequestException(
        `Field "${fieldName}" must be a non-empty string`,
      );
    }
    const trimmed = String(raw).trim();
    if (trimmed.length === 0 || trimmed.length > MAX_ID_LENGTH) {
      throw new BadRequestException(
        `Field "${fieldName}" must be between 1 and ${MAX_ID_LENGTH} characters`,
      );
    }
    return trimmed;
  }

  parseBookId(raw: unknown, fieldName: string = 'book_id'): number {
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      throw new BadRequestException(
        `Field "${fieldName}" must be a positive integer`,
      );
    }
    const trimmed = String(raw).trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new BadRequestException(
        `Field "${fieldName}" must be a positive integer`,
      );
    }
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw new BadRequestException(
        `Field "${fieldName}" must be a positive integer`,
      );
    }
    return num;
  }

  parseOptionalWatchType(raw: unknown): WatchType | undefined {
    if (raw === undefined || raw === null || raw === '') {
      return undefined;
    }
    if (typeof raw !== 'string') {
      throw new BadRequestException(
        'Field "watch_type" must be one of: price_drop, back_in_stock',
      );
    }
    const normalized = raw.trim().toLowerCase() as WatchType;
    if (!VALID_WATCH_TYPES.has(normalized)) {
      throw new BadRequestException(
        'Field "watch_type" must be one of: price_drop, back_in_stock',
      );
    }
    return normalized;
  }

  parseOptionalTargetPrice(raw: unknown): number | null {
    if (raw === undefined || raw === null || raw === '') {
      return null;
    }
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new BadRequestException(
        'Field "target_price" must be a positive number or null',
      );
    }
    const maxValid = this.getPriceMaxValid();
    if (raw <= 0 || raw >= maxValid) {
      throw new BadRequestException(
        `Field "target_price" must be greater than 0 and less than ${maxValid}`,
      );
    }
    return raw;
  }

  parsePendingLimit(raw?: unknown): number {
    if (raw === undefined || raw === null || raw === '') {
      return DEFAULT_PENDING_ALERTS_LIMIT;
    }
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      throw new BadRequestException(
        `Query param "limit" must be an integer between 1 and ${MAX_PENDING_ALERTS_LIMIT}`,
      );
    }
    const trimmed = String(raw).trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new BadRequestException(
        `Query param "limit" must be an integer between 1 and ${MAX_PENDING_ALERTS_LIMIT}`,
      );
    }
    const num = Number(trimmed);
    if (
      !Number.isSafeInteger(num) ||
      num < 1 ||
      num > MAX_PENDING_ALERTS_LIMIT
    ) {
      throw new BadRequestException(
        `Query param "limit" must be an integer between 1 and ${MAX_PENDING_ALERTS_LIMIT}`,
      );
    }
    return num;
  }

  parseAlertStatusUpdate(raw?: UpdateAlertStatusInput): {
    status: AlertDeliveryUpdateStatus;
    errorMessage: string | null;
  } {
    if (!raw || typeof raw.status !== 'string') {
      throw new BadRequestException(
        'Field "status" must be one of: sent, blocked, failed',
      );
    }
    const normalized = raw.status
      .trim()
      .toLowerCase() as AlertDeliveryUpdateStatus;
    if (!VALID_UPDATE_STATUSES.has(normalized)) {
      throw new BadRequestException(
        'Field "status" must be one of: sent, blocked, failed',
      );
    }

    let errorMessage: string | null = null;
    if (raw.error_message !== undefined && raw.error_message !== null) {
      if (typeof raw.error_message !== 'string') {
        throw new BadRequestException(
          'Field "error_message" must be a string or null',
        );
      }
      const trimmed = raw.error_message.trim();
      errorMessage =
        trimmed.length > 0 ? trimmed.slice(0, MAX_ERROR_MESSAGE_LENGTH) : null;
    }

    return { status: normalized, errorMessage };
  }

  private async enrichOfferFormatsFromDb(
    offers: OfferCandidateLike[],
  ): Promise<OfferCandidateLike[]> {
    const urlsMissingFormat = Array.from(
      new Set(
        offers
          .filter((o) => !o.format && typeof o.url === 'string' && o.url.trim())
          .map((o) => o.url.trim()),
      ),
    );
    if (
      urlsMissingFormat.length === 0 ||
      typeof this.prisma?.book?.findMany !== 'function'
    ) {
      return offers;
    }

    try {
      const rows = await this.prisma.book.findMany({
        where: { link: { in: urlsMissingFormat } },
        select: {
          link: true,
          title: true,
          format: { select: { title: true } },
        },
      });
      if (!Array.isArray(rows) || rows.length === 0) {
        return offers;
      }

      const formatByCanonUrl = new Map<string, CanonicalOfferFormat>();
      const titleByLink = new Map<string, string>();

      for (const row of rows) {
        if (!row?.link) continue;
        if (row.title) {
          titleByLink.set(row.link.trim(), row.title);
        }
        const canonUrl =
          canonicalizeOfferUrl(row.link) || row.link.trim().toLowerCase();
        const classified = classifyOfferFormat({
          title: row.title,
          url: row.link,
          format: row.format?.title ?? null,
        });
        const existing = formatByCanonUrl.get(canonUrl);
        formatByCanonUrl.set(
          canonUrl,
          existing ? resolveFormatConflict(existing, classified) : classified,
        );
      }

      return offers.map((offer) => {
        if (offer.format) {
          return offer;
        }
        const trimmedUrl =
          typeof offer.url === 'string' ? offer.url.trim() : '';
        const canonUrl =
          canonicalizeOfferUrl(trimmedUrl) || trimmedUrl.toLowerCase();
        const dbFormat = formatByCanonUrl.get(canonUrl);
        const dbTitle = titleByLink.get(trimmedUrl);
        if (!dbFormat && !dbTitle) {
          return offer;
        }
        return {
          ...offer,
          title: dbTitle ?? offer.title,
          format: dbFormat ?? offer.format,
        };
      });
    } catch {
      return offers;
    }
  }

  private async resolveCurrentBookAndOffers(bookId: number): Promise<{
    id: number;
    title: string;
    isbn: string | null;
    offers: OfferCandidateLike[];
  }> {
    if (
      this.adminCatalogService &&
      typeof this.adminCatalogService.getBookDetail === 'function'
    ) {
      const detail = await this.adminCatalogService.getBookDetail(
        String(bookId),
      );
      const mappedOffers = detail.offers.map(
        (o: CatalogBookOffer & { format?: FormatType | string | null }) => ({
          price: o.price,
          in_stock: o.in_stock,
          store_name: o.store_name,
          url: o.url,
          title: detail.title,
          format: o.format ?? null,
        }),
      );
      return {
        id: bookId,
        title: detail.title,
        isbn: detail.isbn,
        offers: await this.enrichOfferFormatsFromDb(mappedOffers),
      };
    }

    const book = await this.prisma.book.findUnique({
      where: { id: bookId },
      include: {
        store: true,
        format: true,
        prices: {
          orderBy: { recordedAt: 'desc' },
          take: 1,
        },
      },
    });

    if (!book) {
      throw new NotFoundException(`Book ${bookId} not found`);
    }

    const siblingWhere = book.isbn
      ? { isbn: book.isbn }
      : book.normalizedTitle
        ? { normalizedTitle: book.normalizedTitle }
        : { id: book.id };

    const siblingRows =
      typeof this.prisma.book.findMany === 'function'
        ? await this.prisma.book.findMany({
            where: siblingWhere,
            include: {
              store: true,
              format: true,
              prices: {
                orderBy: { recordedAt: 'desc' },
                take: 1,
              },
            },
            take: 50,
          })
        : [book];

    const allRows =
      Array.isArray(siblingRows) && siblingRows.length > 0
        ? siblingRows
        : [book];

    const offers: OfferCandidateLike[] = allRows.map((row) => ({
      price: row.prices?.[0]?.price ?? 0,
      in_stock: Boolean(row.available),
      store_name: row.store?.title ?? 'Unknown',
      url: row.link,
      title: row.title,
      format:
        (row as { format?: { title?: string | null } | null }).format?.title ??
        null,
    }));

    return {
      id: book.id,
      title: book.title,
      isbn: book.isbn ?? null,
      offers,
    };
  }

  /**
   * POST /api/watches
   */
  async createWatch(input?: CreateWatchInput): Promise<WatchListItemResponse> {
    const userId = this.parseRequiredStringId(input?.user_id, 'user_id');
    const bookId = this.parseBookId(input?.book_id, 'book_id');
    const requestedWatchType = this.parseOptionalWatchType(input?.watch_type);
    const targetPrice = this.parseOptionalTargetPrice(input?.target_price);

    const bookInfo = await this.resolveCurrentBookAndOffers(bookId);
    const lowestValidOffer = selectLowestValidInStockOffer(
      bookInfo.offers,
      this.getPriceMaxValid(),
    );

    const resolvedWatchType: WatchType =
      requestedWatchType ?? (lowestValidOffer ? 'price_drop' : 'back_in_stock');

    const initialPrice =
      resolvedWatchType === 'price_drop'
        ? (lowestValidOffer?.price ?? null)
        : null;
    const lastSeenPrice = initialPrice;

    const existing = await this.prisma.priceWatch.findUnique({
      where: {
        userId_bookId_watchType: {
          userId,
          bookId,
          watchType: resolvedWatchType,
        },
      },
    });

    // Idempotent when an active watch already exists for (user_id, book_id, watch_type)
    if (existing && existing.isActive) {
      return {
        watch_id: existing.id,
        user_id: existing.userId,
        book_id: String(existing.bookId),
        watch_type: existing.watchType as WatchType,
        title: bookInfo.title,
        isbn: bookInfo.isbn,
        initial_price: existing.initialPrice,
        last_seen_price: existing.lastSeenPrice,
        target_price: existing.targetPrice,
        currency: existing.currency,
        is_active: existing.isActive,
        created_at: existing.createdAt.toISOString(),
      };
    }

    // Enforce per-user active watch cap before creating or reactivating
    const limit = this.getMaxTrackedBooksPerUser();
    const activeCount = await this.prisma.priceWatch.count({
      where: {
        userId,
        isActive: true,
      },
    });

    if (activeCount >= limit) {
      throw new ConflictException({
        code: 'WATCH_LIMIT_REACHED',
        limit,
      });
    }

    const saved = existing
      ? await this.prisma.priceWatch.update({
          where: { id: existing.id },
          data: {
            isActive: true,
            initialPrice,
            lastSeenPrice,
            targetPrice,
            lastNotifiedAt: null,
          },
        })
      : await this.prisma.priceWatch.create({
          data: {
            userId,
            bookId,
            watchType: resolvedWatchType,
            initialPrice,
            lastSeenPrice,
            targetPrice,
            currency: 'UAH',
            isActive: true,
          },
        });

    return {
      watch_id: saved.id,
      user_id: saved.userId,
      book_id: String(saved.bookId),
      watch_type: saved.watchType as WatchType,
      title: bookInfo.title,
      isbn: bookInfo.isbn,
      initial_price: saved.initialPrice,
      last_seen_price: saved.lastSeenPrice,
      target_price: saved.targetPrice,
      currency: saved.currency,
      is_active: saved.isActive,
      created_at: saved.createdAt.toISOString(),
    };
  }

  /**
   * GET /api/watches?user_id=<string>
   */
  async listUserWatches(
    rawUserId: unknown,
  ): Promise<WatchGetListItemResponse[]> {
    const userId = this.parseRequiredStringId(rawUserId, 'user_id');

    const rows = await this.prisma.priceWatch.findMany({
      where: {
        userId,
        isActive: true,
      },
      include: {
        book: {
          select: {
            id: true,
            title: true,
            isbn: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    return rows.map((row) => ({
      watch_id: row.id,
      book_id: String(row.bookId),
      watch_type: row.watchType as WatchType,
      title: row.book?.title ?? '',
      isbn: row.book?.isbn ?? null,
      initial_price: row.initialPrice,
      last_seen_price: row.lastSeenPrice,
      target_price: row.targetPrice,
      currency: row.currency,
      created_at: row.createdAt.toISOString(),
    }));
  }

  /**
   * DELETE /api/watches/:book_id?user_id=<string>&watch_type=<optional>
   */
  async deleteWatch(
    rawBookId: unknown,
    rawUserId: unknown,
    rawWatchType?: unknown,
  ): Promise<DeleteWatchResponse> {
    const bookId = this.parseBookId(rawBookId, 'book_id');
    const userId = this.parseRequiredStringId(rawUserId, 'user_id');
    const watchType = this.parseOptionalWatchType(rawWatchType);

    await this.prisma.priceWatch.updateMany({
      where: {
        userId,
        bookId,
        isActive: true,
        ...(watchType ? { watchType } : {}),
      },
      data: {
        isActive: false,
      },
    });

    return { ok: true };
  }

  /**
   * POST /api/watches/users/:user_id/deactivate
   */
  async deactivateAllUserWatches(
    rawUserId: unknown,
  ): Promise<DeactivateUserWatchesResponse> {
    const userId = this.parseRequiredStringId(rawUserId, 'user_id');

    const result = await this.prisma.priceWatch.updateMany({
      where: {
        userId,
        isActive: true,
      },
      data: {
        isActive: false,
      },
    });

    return {
      ok: true,
      deactivated_count: result?.count ?? 0,
    };
  }

  /**
   * GET /api/alerts/pending?limit=50
   */
  async getPendingAlerts(
    rawLimit?: unknown,
  ): Promise<PendingAlertItemResponse[]> {
    const limit = this.parsePendingLimit(rawLimit);

    const rows = await this.prisma.priceAlertLog.findMany({
      where: {
        status: 'pending',
      },
      include: {
        book: {
          select: {
            id: true,
            title: true,
            isbn: true,
          },
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
      take: limit,
    });

    return rows.map((row) => ({
      id: row.id,
      watch_id: row.watchId,
      user_id: row.userId,
      book_id: String(row.bookId),
      title: row.book?.title ?? '',
      isbn: row.book?.isbn ?? null,
      alert_type: row.alertType as WatchType,
      old_price: row.oldPrice,
      new_price: row.newPrice,
      store_name: row.storeName,
      store_url: row.storeUrl,
      status: row.status as AlertStatus,
      created_at: row.createdAt.toISOString(),
    }));
  }

  /**
   * PATCH /api/alerts/:id/status
   */
  async updateAlertStatus(
    rawAlertId: unknown,
    body?: UpdateAlertStatusInput,
  ): Promise<UpdateAlertStatusResponse> {
    const alertId = this.parseRequiredStringId(rawAlertId, 'id');
    const { status, errorMessage } = this.parseAlertStatusUpdate(body);

    const existing = await this.prisma.priceAlertLog.findUnique({
      where: { id: alertId },
    });

    if (!existing) {
      throw new NotFoundException(`Alert ${alertId} not found`);
    }

    const updated = await this.prisma.priceAlertLog.update({
      where: { id: alertId },
      data: {
        status,
        errorMessage,
      },
    });

    let deactivatedWatchesCount: number | undefined;
    if (status === 'blocked') {
      const deactivated = await this.prisma.priceWatch.updateMany({
        where: {
          userId: existing.userId,
          isActive: true,
        },
        data: {
          isActive: false,
        },
      });
      deactivatedWatchesCount = deactivated?.count ?? 0;
    }

    return {
      id: updated.id,
      watch_id: updated.watchId,
      user_id: updated.userId,
      book_id: String(updated.bookId),
      status: updated.status as AlertDeliveryUpdateStatus,
      error_message: updated.errorMessage,
      updated_at: updated.updatedAt.toISOString(),
      ...(deactivatedWatchesCount !== undefined
        ? { deactivated_watches_count: deactivatedWatchesCount }
        : {}),
    };
  }

  /**
   * Scheduled price check job (configurable via PRICE_CHECK_CRON & ENABLE_PRICE_ALERTS_CRON).
   */
  @Cron(process.env.PRICE_CHECK_CRON || DEFAULT_PRICE_CHECK_CRON, {
    name: 'priceAlertsCheck',
    timeZone: 'Europe/Kyiv',
    waitForCompletion: true,
    disabled:
      (process.env.ENABLE_PRICE_ALERTS_CRON ?? 'true').trim().toLowerCase() ===
      'false',
  })
  async handleScheduledPriceCheck(): Promise<PriceCheckRunResponse | null> {
    if (!this.isCronEnabled()) {
      this.logger.log(
        '[PRICE ALERTS] Scheduled run skipped (ENABLE_PRICE_ALERTS_CRON=false)',
      );
      return null;
    }
    return this.runPriceCheckCycle();
  }

  /**
   * Executes one deduplicated price-check cycle across all distinct tracked books.
   * Protected against concurrent overlaps by both an in-memory guard and a Redis lock.
   */
  async runPriceCheckCycle(
    options?: PriceCheckCycleOptions,
  ): Promise<PriceCheckRunResponse> {
    const startedAtMs = Date.now();
    const now = options?.now ?? new Date();
    const delayMs =
      options?.delayBetweenBooksMs ?? this.getDelayBetweenBooksMs();

    if (this.isCheckRunning) {
      this.logger.warn(
        '[PRICE ALERTS] Price check cycle skipped — previous run still in progress',
      );
      return {
        books_checked: 0,
        alerts_created: 0,
        duration_ms: Date.now() - startedAtMs,
      };
    }

    const lockToken = randomUUID();
    if (
      this.redisService &&
      typeof this.redisService.acquireLock === 'function'
    ) {
      const acquired = await this.redisService.acquireLock(
        PRICE_CHECK_LOCK_KEY,
        lockToken,
        PRICE_CHECK_LOCK_TTL_SECONDS,
      );
      if (!acquired) {
        this.logger.warn(
          '[PRICE ALERTS] Price check cycle skipped — distributed Redis lock already held',
        );
        return {
          books_checked: 0,
          alerts_created: 0,
          duration_ms: Date.now() - startedAtMs,
        };
      }
    }

    this.isCheckRunning = true;
    let booksChecked = 0;
    let alertsCreated = 0;

    try {
      const activeWatches = await this.prisma.priceWatch.findMany({
        where: { isActive: true },
        orderBy: { createdAt: 'asc' },
      });

      const watchesByBookId = new Map<number, typeof activeWatches>();
      for (const watch of activeWatches) {
        const list = watchesByBookId.get(watch.bookId) ?? [];
        list.push(watch);
        watchesByBookId.set(watch.bookId, list);
      }

      const distinctBookIds = Array.from(watchesByBookId.keys());
      const maxValidPrice = this.getPriceMaxValid();

      for (let idx = 0; idx < distinctBookIds.length; idx += 1) {
        const bookId = distinctBookIds[idx];
        const bookWatches = watchesByBookId.get(bookId) ?? [];

        try {
          const offers = await this.refreshBookOffers(bookId);
          booksChecked += 1;

          const lowestValid = selectLowestValidInStockOffer(
            offers,
            maxValidPrice,
          );
          if (!lowestValid) {
            continue;
          }

          for (const watch of bookWatches) {
            if (
              watch.watchType === 'price_drop' &&
              watch.lastSeenPrice === null
            ) {
              // Establish initial baseline without alerting if created without an initial price
              await this.prisma.priceWatch.update({
                where: { id: watch.id },
                data: {
                  initialPrice: watch.initialPrice ?? lowestValid.price,
                  lastSeenPrice: lowestValid.price,
                },
              });
              continue;
            }

            // Do NOT raise lastSeenPrice on temporary price increases; evaluate via shared rule function
            const evaluation = evaluateWatchAlertRule(
              watch,
              lowestValid.price,
              now,
              maxValidPrice,
            );
            if (!evaluation.would_trigger) {
              continue;
            }

            if (watch.watchType === 'price_drop') {
              await this.prisma.priceAlertLog.create({
                data: {
                  watchId: watch.id,
                  userId: watch.userId,
                  bookId: watch.bookId,
                  alertType: 'price_drop',
                  oldPrice: evaluation.old_price,
                  newPrice: evaluation.new_price,
                  storeName: lowestValid.store_name,
                  storeUrl: lowestValid.store_url,
                  status: 'pending',
                },
              });

              await this.prisma.priceWatch.update({
                where: { id: watch.id },
                data: {
                  lastSeenPrice: lowestValid.price,
                  lastNotifiedAt: now,
                },
              });

              alertsCreated += 1;
            } else if (watch.watchType === 'back_in_stock') {
              await this.prisma.priceAlertLog.create({
                data: {
                  watchId: watch.id,
                  userId: watch.userId,
                  bookId: watch.bookId,
                  alertType: 'back_in_stock',
                  oldPrice: null,
                  newPrice: evaluation.new_price,
                  storeName: lowestValid.store_name,
                  storeUrl: lowestValid.store_url,
                  status: 'pending',
                },
              });

              await this.prisma.priceWatch.update({
                where: { id: watch.id },
                data: {
                  lastNotifiedAt: now,
                  lastSeenPrice: lowestValid.price,
                  isActive: false,
                },
              });

              alertsCreated += 1;
            }
          }
        } catch (bookError) {
          this.logger.warn(
            `[PRICE ALERTS] Failed to check book ${bookId}: ${bookError instanceof Error ? bookError.message : String(bookError)}`,
          );
        }

        if (delayMs > 0 && idx < distinctBookIds.length - 1) {
          await sleep(delayMs);
        }
      }

      this.lastRunAt = now.toISOString();
      this.lastRunStatus = 'ok';

      return {
        books_checked: booksChecked,
        alerts_created: alertsCreated,
        duration_ms: Date.now() - startedAtMs,
      };
    } catch (error) {
      this.lastRunAt = now.toISOString();
      this.lastRunStatus = 'error';
      this.logger.error(
        `[PRICE ALERTS] Price check cycle failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    } finally {
      this.isCheckRunning = false;
      if (
        this.redisService &&
        typeof this.redisService.releaseLock === 'function'
      ) {
        await this.redisService.releaseLock(PRICE_CHECK_LOCK_KEY, lockToken);
      }
    }
  }

  private async refreshBookOffers(
    bookId: number,
  ): Promise<OfferCandidateLike[]> {
    if (
      this.adminCatalogService &&
      typeof this.adminCatalogService.refreshBook === 'function'
    ) {
      const refreshed = await this.adminCatalogService.refreshBook(
        String(bookId),
      );
      const mappedOffers = refreshed.offers.map(
        (o: CatalogBookOffer & { format?: FormatType | string | null }) => ({
          price: o.price,
          in_stock: o.in_stock,
          store_name: o.store_name,
          url: o.url,
          title: refreshed.title,
          format: o.format ?? null,
        }),
      );
      return this.enrichOfferFormatsFromDb(mappedOffers);
    }

    const fallback = await this.resolveCurrentBookAndOffers(bookId);
    return fallback.offers;
  }

  /**
   * GET /api/admin/alerts/stats
   */
  async getAdminStats(
    now: Date = new Date(),
  ): Promise<AdminAlertsStatsResponse> {
    const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const [
      activeWatchesCount,
      distinctBooks,
      pendingAlertsCount,
      alertsSent24h,
      blockedDuringAlerts24h,
    ] = await Promise.all([
      this.prisma.priceWatch.count({
        where: { isActive: true },
      }),
      typeof this.prisma.priceWatch.groupBy === 'function'
        ? this.prisma.priceWatch.groupBy({
            by: ['bookId'],
            where: { isActive: true },
          })
        : this.prisma.priceWatch
            .findMany({
              where: { isActive: true },
              select: { bookId: true },
            })
            .then((rows) => {
              const uniqueIds = new Set(rows.map((r) => r.bookId));
              return Array.from(uniqueIds).map((bookId) => ({ bookId }));
            }),
      this.prisma.priceAlertLog.count({
        where: { status: 'pending' },
      }),
      this.prisma.priceAlertLog.count({
        where: {
          status: 'sent',
          updatedAt: { gte: since24h },
        },
      }),
      this.prisma.priceAlertLog.count({
        where: {
          status: 'blocked',
          updatedAt: { gte: since24h },
        },
      }),
    ]);

    return {
      active_watches_count: activeWatchesCount,
      unique_tracked_books_count: Array.isArray(distinctBooks)
        ? distinctBooks.length
        : 0,
      pending_alerts_count: pendingAlertsCount,
      alerts_sent_24h: alertsSent24h,
      blocked_during_alerts_24h: blockedDuringAlerts24h,
      last_run_at: this.lastRunAt,
      last_run_status: this.lastRunStatus,
    };
  }

  private parseSimulatedPrice(raw: unknown): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new BadRequestException(
        'Field "simulated_price" must be a finite number',
      );
    }
    return raw;
  }

  private parseOptionalBoolean(
    raw: unknown,
    fieldName: string,
    defaultValue: boolean,
  ): boolean {
    if (raw === undefined || raw === null) {
      return defaultValue;
    }
    if (typeof raw !== 'boolean') {
      throw new BadRequestException(`Field "${fieldName}" must be a boolean`);
    }
    return raw;
  }

  private parseOptionalStoreName(raw: unknown): string {
    if (raw === undefined || raw === null || raw === '') {
      return DEFAULT_SIMULATED_STORE_NAME;
    }
    if (typeof raw !== 'string') {
      throw new BadRequestException('Field "store_name" must be a string');
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_STORE_NAME_LENGTH) {
      throw new BadRequestException(
        `Field "store_name" must be between 1 and ${MAX_STORE_NAME_LENGTH} characters`,
      );
    }
    return trimmed;
  }

  private parseOptionalStoreUrl(raw: unknown): string {
    if (raw === undefined || raw === null || raw === '') {
      return DEFAULT_SIMULATED_STORE_URL;
    }
    if (typeof raw !== 'string') {
      throw new BadRequestException('Field "store_url" must be a string');
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_STORE_URL_LENGTH) {
      throw new BadRequestException(
        `Field "store_url" must be between 1 and ${MAX_STORE_URL_LENGTH} characters`,
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new BadRequestException(
        'Field "store_url" must be a valid http or https URL',
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BadRequestException(
        'Field "store_url" must use http or https protocol',
      );
    }
    return trimmed;
  }

  /**
   * POST /api/admin/alerts/simulate
   * Evaluates production alert rules in memory against an active PriceWatch.
   * Never modifies Book, Offer, or PriceWatch records.
   */
  async simulateAlert(
    input?: SimulateAlertInput,
    now: Date = new Date(),
  ): Promise<SimulateAlertResponse> {
    const userId = this.parseRequiredStringId(input?.user_id, 'user_id');
    const bookId = this.parseBookId(input?.book_id, 'book_id');
    const simulatedPrice = this.parseSimulatedPrice(input?.simulated_price);
    const watchType: WatchType =
      this.parseOptionalWatchType(input?.watch_type) ?? 'price_drop';
    const storeName = this.parseOptionalStoreName(input?.store_name);
    const storeUrl = this.parseOptionalStoreUrl(input?.store_url);
    const enqueueAlert = this.parseOptionalBoolean(
      input?.enqueue_alert,
      'enqueue_alert',
      false,
    );

    const watch = await this.prisma.priceWatch.findUnique({
      where: {
        userId_bookId_watchType: {
          userId,
          bookId,
          watchType,
        },
      },
    });

    if (!watch || !watch.isActive) {
      throw new NotFoundException({
        code: 'WATCH_NOT_FOUND',
        message: 'Active price watch not found',
      });
    }

    const evaluation = evaluateWatchAlertRule(
      watch,
      simulatedPrice,
      now,
      this.getPriceMaxValid(),
    );

    let alertLogId: string | null = null;
    if (enqueueAlert && evaluation.would_trigger) {
      const created = await this.prisma.priceAlertLog.create({
        data: {
          watchId: watch.id,
          userId: watch.userId,
          bookId: watch.bookId,
          alertType: watchType,
          oldPrice: evaluation.old_price,
          newPrice: evaluation.new_price,
          storeName,
          storeUrl,
          status: 'pending',
        },
      });
      alertLogId = created.id;
    }

    return {
      dry_run: !enqueueAlert,
      would_trigger: evaluation.would_trigger,
      reason: evaluation.reason,
      watch_id: watch.id,
      old_price: evaluation.old_price,
      new_price: evaluation.new_price,
      drop_amount: evaluation.drop_amount,
      drop_percent: evaluation.drop_percent,
      cooldown_ok: evaluation.cooldown_ok,
      alert_log_id: alertLogId,
    };
  }

  /**
   * DELETE /api/admin/alerts/logs?user_id=<string>
   * Deletes PriceAlertLog rows belonging only to the specified user_id.
   */
  async deleteAlertLogsForUser(
    rawUserId: unknown,
  ): Promise<DeleteAlertLogsResponse> {
    const userId = this.parseRequiredStringId(rawUserId, 'user_id');

    const result = await this.prisma.priceAlertLog.deleteMany({
      where: { userId },
    });

    return {
      ok: true,
      deleted_count: result?.count ?? 0,
    };
  }
}

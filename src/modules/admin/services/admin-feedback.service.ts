import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminTelegramService } from './admin-telegram.service';

export type ReviewedFilter = 'all' | 'true' | 'false';

export interface AdminFeedbackItem {
  id: number;
  user_id: string;
  telegram_id: string;
  username: string | null;
  message: string;
  created_at: string;
  reviewed: boolean;
  admin_reply_text: string | null;
  replied_at: string | null;
}

export interface AdminFeedbackListResponse {
  items: AdminFeedbackItem[];
  page: number;
  limit: number;
  total: number;
  total_pages: number;
  unreviewed_count: number;
}

export type AdminFeedbackReplyResponse =
  | {
      ok: true;
      replied_at: string;
      admin_reply_text: string;
    }
  | {
      ok: false;
      reason: 'user_blocked_bot';
    };

interface FeedbackRowWithRelations {
  id: number;
  userId: bigint;
  message: string | null;
  reviewed: boolean;
  adminReplyText?: string | null;
  repliedAt?: Date | string | null;
  createdAt: Date | string;
  user?: {
    telegramId: bigint;
    username: string | null;
  } | null;
  category?: {
    key: string;
    description: string;
  } | null;
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function mapFeedbackRow(row: FeedbackRowWithRelations): AdminFeedbackItem {
  const createdAt =
    row.createdAt instanceof Date
      ? row.createdAt.toISOString()
      : new Date(row.createdAt).toISOString();

  return {
    id: row.id,
    user_id: row.user ? String(row.user.telegramId) : String(row.userId),
    telegram_id: row.user ? String(row.user.telegramId) : '',
    username: row.user?.username ?? null,
    message:
      row.message ?? row.category?.description ?? row.category?.key ?? '',
    created_at: createdAt,
    reviewed: Boolean(row.reviewed),
    admin_reply_text: row.adminReplyText ?? null,
    replied_at: toIsoOrNull(row.repliedAt),
  };
}

@Injectable()
export class AdminFeedbackService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly telegramService?: AdminTelegramService,
  ) {}

  private parseFeedbackId(rawId: string): number {
    if (!/^\d+$/.test(rawId)) {
      throw new BadRequestException('Feedback id must be a positive integer');
    }
    const id = Number.parseInt(rawId, 10);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new BadRequestException('Feedback id must be a positive integer');
    }
    return id;
  }

  parseListQuery(query: { page?: string; limit?: string; reviewed?: string }): {
    page: number;
    limit: number;
    reviewed: ReviewedFilter;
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

    const rawReviewed = query.reviewed ?? 'all';
    if (
      rawReviewed !== 'all' &&
      rawReviewed !== 'true' &&
      rawReviewed !== 'false'
    ) {
      throw new BadRequestException(
        'reviewed must be one of "all", "true", or "false"',
      );
    }

    return { page, limit, reviewed: rawReviewed };
  }

  async listFeedback(params: {
    page: number;
    limit: number;
    reviewed: ReviewedFilter;
  }): Promise<AdminFeedbackListResponse> {
    const { page, limit, reviewed } = params;
    const where = reviewed === 'all' ? {} : { reviewed: reviewed === 'true' };

    const [rows, total, unreviewedCount] = await Promise.all([
      this.prisma.feedback.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        include: {
          user: {
            select: {
              telegramId: true,
              username: true,
            },
          },
          category: {
            select: {
              key: true,
              description: true,
            },
          },
        },
      }),
      this.prisma.feedback.count({ where }),
      this.prisma.feedback.count({ where: { reviewed: false } }),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      items: rows.map((row) => mapFeedbackRow(row)),
      page,
      limit,
      total,
      total_pages: totalPages,
      unreviewed_count: unreviewedCount,
    };
  }

  async updateReviewed(
    rawId: string,
    reviewed: unknown,
  ): Promise<AdminFeedbackItem> {
    const id = this.parseFeedbackId(rawId);
    if (typeof reviewed !== 'boolean') {
      throw new BadRequestException('Field "reviewed" must be a boolean');
    }

    const existing = await this.prisma.feedback.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException(`Feedback item ${id} not found`);
    }

    const updated = await this.prisma.feedback.update({
      where: { id },
      data: { reviewed },
      include: {
        user: {
          select: {
            telegramId: true,
            username: true,
          },
        },
        category: {
          select: {
            key: true,
            description: true,
          },
        },
      },
    });

    return mapFeedbackRow(updated);
  }

  async replyToFeedback(
    rawId: string,
    rawText: unknown,
  ): Promise<AdminFeedbackReplyResponse> {
    const id = this.parseFeedbackId(rawId);
    if (!this.telegramService) {
      throw new ServiceUnavailableException(
        'Telegram messaging service is unavailable',
      );
    }
    const text = this.telegramService.validateMessageText(rawText);

    const feedback = await this.prisma.feedback.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            telegramId: true,
          },
        },
      },
    });

    if (!feedback) {
      throw new NotFoundException(`Feedback item ${id} not found`);
    }

    if (!feedback.user?.telegramId) {
      throw new BadRequestException(
        `Feedback item ${id} has no associated Telegram user`,
      );
    }

    const delivery = await this.telegramService.sendDirectMessage(
      String(feedback.user.telegramId),
      text,
    );

    if (!delivery.ok) {
      return { ok: false, reason: 'user_blocked_bot' };
    }

    const repliedAt = new Date();
    await this.prisma.feedback.update({
      where: { id },
      data: {
        adminReplyText: text,
        repliedAt,
        reviewed: true,
      },
    });

    return {
      ok: true,
      replied_at: repliedAt.toISOString(),
      admin_reply_text: text,
    };
  }
}

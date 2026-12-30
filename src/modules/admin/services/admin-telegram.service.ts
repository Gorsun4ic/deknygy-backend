import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { parseAdminChatIds } from './admin-broadcast.service';

export type DirectMessageResult =
  { ok: true } | { ok: false; reason: 'user_blocked_bot' };

interface TelegramErrorShape {
  response?: {
    status?: number;
    data?: {
      description?: string;
      error_code?: number;
    };
  };
  status?: number;
  message?: string;
}

const MAX_TELEGRAM_MESSAGE_LENGTH = 4096;

function sanitizeTelegramError(error: unknown): string {
  const err = error as TelegramErrorShape;
  const description = err?.response?.data?.description;
  const raw =
    typeof description === 'string' && description.trim().length > 0
      ? description
      : error instanceof Error
        ? error.message
        : typeof error === 'string'
          ? error
          : 'Failed to send Telegram message';

  return raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot***:***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

@Injectable()
export class AdminTelegramService {
  private readonly logger = new Logger(AdminTelegramService.name);

  constructor(
    private readonly httpService: HttpService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  private getEnv(key: string): string | undefined {
    return this.configService?.get<string>(key) ?? process.env[key];
  }

  getBotToken(): string {
    return (
      this.getEnv('BOT_TOKEN') ||
      this.getEnv('TELEGRAM_BOT_TOKEN') ||
      ''
    ).trim();
  }

  private parseBigIntIds(rawIds: string[]): bigint[] {
    const unique = new Set<string>();
    const result: bigint[] = [];
    for (const rawId of rawIds) {
      if (/^-?\d+$/.test(rawId) && !unique.has(rawId)) {
        unique.add(rawId);
        try {
          result.push(BigInt(rawId));
        } catch {
          // Ignore out-of-range values
        }
      }
    }
    return result;
  }

  /**
   * Resolves globally excluded user Telegram IDs from EXCLUDED_USER_IDS
   * (falling back to ADMIN_CHAT_ID when EXCLUDED_USER_IDS is unset or empty).
   * Returns only validated BigInts safe to bind into parameterized SQL IN (...) clauses.
   */
  getExcludedUserBigInts(): bigint[] {
    const rawExcluded = this.getEnv('EXCLUDED_USER_IDS');
    if (rawExcluded && rawExcluded.trim().length > 0) {
      return this.parseBigIntIds(parseAdminChatIds(rawExcluded));
    }
    return this.parseBigIntIds(parseAdminChatIds(this.getEnv('ADMIN_CHAT_ID')));
  }

  /**
   * Resolves all configured admin Telegram IDs from ADMIN_CHAT_ID, ADMIN_IDS, and ADMIN_ID.
   * Returns only valid numeric BigInts safe to bind into parameterized SQL IN (...) clauses.
   */
  getAdminTelegramBigInts(): bigint[] {
    const combined = [
      ...parseAdminChatIds(this.getEnv('ADMIN_CHAT_ID')),
      ...parseAdminChatIds(this.getEnv('ADMIN_IDS')),
      ...parseAdminChatIds(this.getEnv('ADMIN_ID')),
    ];
    return this.parseBigIntIds(combined);
  }

  validateMessageText(rawText: unknown): string {
    if (typeof rawText !== 'string') {
      throw new BadRequestException('Field "text" must be a non-empty string');
    }
    const trimmed = rawText.trim();
    if (trimmed.length === 0) {
      throw new BadRequestException('Field "text" cannot be empty');
    }
    if (trimmed.length > MAX_TELEGRAM_MESSAGE_LENGTH) {
      throw new BadRequestException(
        `Field "text" exceeds Telegram limit of ${MAX_TELEGRAM_MESSAGE_LENGTH} characters`,
      );
    }
    return trimmed;
  }

  async sendDirectMessage(
    chatId: string,
    text: string,
  ): Promise<DirectMessageResult> {
    const botToken = this.getBotToken();
    if (!botToken) {
      throw new ServiceUnavailableException(
        'Telegram bot token is not configured (set BOT_TOKEN)',
      );
    }

    const endpoint = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;

    try {
      await firstValueFrom(
        this.httpService.post(
          endpoint,
          {
            chat_id: chatId,
            text,
            disable_web_page_preview: true,
          },
          { timeout: 10_000 },
        ),
      );
      return { ok: true };
    } catch (error: unknown) {
      const err = error as TelegramErrorShape;
      const status =
        err?.response?.status ?? err?.response?.data?.error_code ?? err?.status;

      if (status === 403) {
        this.logger.warn(
          `[AdminTelegram] User ${chatId} blocked the bot (HTTP 403)`,
        );
        return { ok: false, reason: 'user_blocked_bot' };
      }

      const safeMessage = sanitizeTelegramError(error);
      this.logger.error(
        `[AdminTelegram] Failed sending message to chat ${chatId} (status=${status ?? 'ERR'}): ${safeMessage}`,
      );
      throw new BadGatewayException(`Telegram API error: ${safeMessage}`);
    }
  }
}

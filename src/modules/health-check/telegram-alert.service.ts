import { Injectable, Logger, Optional } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { redactUrlCredentials } from '../common/http/resilient-http.config';

export interface StoreHealthAlertPayload {
  storeName: string;
  timestamp: string;
  errorRate: number;
  failedQueries: number;
  queriesRun: number;
  totalResults: number;
  avgLatencyMs: number;
  statusCodes: Record<string, number>;
  reasons: string[];
  errorSnippet?: string;
}

@Injectable()
export class TelegramAlertService {
  private readonly logger = new Logger(TelegramAlertService.name);

  constructor(
    private readonly httpService: HttpService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  private getEnv(key: string): string | undefined {
    return this.configService?.get<string>(key) ?? process.env[key];
  }

  private sanitizeSnippet(snippet?: string): string {
    if (!snippet) return 'None';
    return snippet
      .replace(/https?:\/\/[^\s]+/gi, (match) => redactUrlCredentials(match))
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^:\s/@]+:[^@\s/]+@/gi, '$1***:***@')
      .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot***:***')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
  }

  formatAlertMessage(payload: StoreHealthAlertPayload): string {
    const errorPct = (payload.errorRate * 100).toFixed(0);
    const statusSummary =
      Object.entries(payload.statusCodes)
        .map(([code, count]) => `${code}×${count}`)
        .join(', ') || 'N/A';

    return [
      `[ALERT] Bookstore Health Check Failed: ${payload.storeName}`,
      `Time: ${payload.timestamp}`,
      `Reason: ${payload.reasons.join('; ')}`,
      `Results: ${payload.totalResults} across ${payload.queriesRun} queries`,
      `Errors: ${payload.failedQueries}/${payload.queriesRun} (${errorPct}%) | Avg latency: ${payload.avgLatencyMs}ms`,
      `Status codes: ${statusSummary}`,
      `Error snippet: ${this.sanitizeSnippet(payload.errorSnippet)}`,
    ].join('\n');
  }

  private parseAdminChatIds(raw?: string): string[] {
    if (!raw || !raw.trim()) return [];
    const trimmed = raw.trim();

    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return Array.from(
            new Set(
              parsed
                .map((id) => String(id).trim())
                .filter((id) => id.length > 0),
            ),
          );
        }
      } catch {
        // Fall back to delimiter splitting below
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

  async sendStoreHealthAlert(
    payload: StoreHealthAlertPayload,
  ): Promise<boolean> {
    const rawAdminIds =
      this.getEnv('ADMIN_IDS') ||
      this.getEnv('ADMIN_ID') ||
      this.getEnv('ADMIN_CHAT_ID') ||
      '';
    const adminChatIds = this.parseAdminChatIds(rawAdminIds);
    const botToken = (
      this.getEnv('BOT_TOKEN') ||
      this.getEnv('TELEGRAM_BOT_TOKEN') ||
      ''
    ).trim();
    const webhookUrl = (
      this.getEnv('BOT_WEBHOOK_HEALTH_ALERT_URL') || ''
    ).trim();

    const text = this.formatAlertMessage(payload);

    if (botToken && adminChatIds.length > 0) {
      const endpoint = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
      let deliveredCount = 0;

      for (const chatId of adminChatIds) {
        try {
          await firstValueFrom(
            this.httpService.post(
              endpoint,
              {
                chat_id: chatId,
                text,
                disable_web_page_preview: true,
              },
              { timeout: 8000 },
            ),
          );
          deliveredCount += 1;
          this.logger.log(
            `[TelegramAlert] Sent health alert for "${payload.storeName}" to chat ${chatId}`,
          );
        } catch (error) {
          this.logger.error(
            `[TelegramAlert] Failed to send Telegram Bot API alert for "${payload.storeName}" to chat ${chatId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (deliveredCount > 0) {
        return true;
      }
    }

    if (webhookUrl) {
      try {
        const apiToken = (this.getEnv('API_SECURE_TOKEN') || '').trim();
        await firstValueFrom(
          this.httpService.post(
            webhookUrl,
            {
              chatId: adminChatIds[0] || undefined,
              chatIds: adminChatIds.length > 0 ? adminChatIds : undefined,
              message: text,
              alert: payload,
            },
            {
              timeout: 8000,
              headers: apiToken ? { 'x-api-key': apiToken } : undefined,
            },
          ),
        );
        this.logger.log(
          `[TelegramAlert] Sent health alert for "${payload.storeName}" via webhook`,
        );
        return true;
      } catch (error) {
        this.logger.error(
          `[TelegramAlert] Failed to send webhook health alert for "${payload.storeName}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    this.logger.warn(
      `[TelegramAlert] Alert NOT delivered for "${payload.storeName}" (configure BOT_TOKEN + ADMIN_IDS or BOT_WEBHOOK_HEALTH_ALERT_URL). Alert body:\n${text}`,
    );
    return false;
  }
}

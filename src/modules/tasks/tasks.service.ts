import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { StatsService } from '../analytics/services/stats/stats.service';
import { GoogleSheetsService } from '../analytics/services/stats/update_csv.service';
import { BotReportsService } from '../webhooks/bot.reports.service';
import { IDailyStats } from '../common/interfaces/api/stats';
import {
  StoreHealthService,
  type SmokeTestOptions,
} from '../health-check/store-health.service';

@Injectable()
export class TasksService {
  private readonly logger = new Logger(TasksService.name);
  private readonly SHEET_NAME = process.env.GOOGLE_SHEET_NAME;
  private readonly JSON_KEYFILE = process.env.GOOGLE_SHEET_JSON_KEYFILE;
  private readonly SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID;
  constructor(
    private readonly statsService: StatsService,
    private readonly googleSheetsService: GoogleSheetsService,
    private readonly botReportsService: BotReportsService,
    @Optional() private readonly storeHealthService?: StoreHealthService,
  ) {}

  private async updateGoogleSheets(stats) {
    if (!this.SHEET_NAME || !this.JSON_KEYFILE || !this.SPREADSHEET_ID) {
      return;
    }
    await this.googleSheetsService.updateOrAddTableRow(
      this.SPREADSHEET_ID,
      this.SHEET_NAME,
      stats,
      this.JSON_KEYFILE,
    );
  }

  // Daily report
  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT, {
    name: 'sendDailyReport',
    timeZone: 'Europe/Kyiv',
  })
  async sendDailyReport() {
    this.logger.log('Sending daily report');
    try {
      const yesterday = new Date();
      yesterday.setHours(0, 0, 0, 0); // Start of today
      yesterday.setDate(yesterday.getDate() - 1);

      const stats: IDailyStats =
        await this.statsService.getTotalStatsForADay(yesterday);
      this.logger.log(stats);
      try {
        await this.botReportsService.sendDailyReport(stats);
      } catch (error) {
        this.logger.error('Error sending daily report to bot', error);
      }
      try {
        await this.updateGoogleSheets([
          yesterday,
          stats.newUsers,
          stats.searches,
          stats.newUsersWhoMadeAQuery,
          0,
          0,
          stats.feedbacks,
        ]);
      } catch (error) {
        this.logger.error('Error updating Google sheets', error);
      }
    } catch (error) {
      this.logger.error('Error sending daily report', error);
    }
  }

  // Hourly report
  @Cron(CronExpression.EVERY_HOUR, {
    name: 'sendHourlyReport',
    timeZone: 'Europe/Kyiv',
  })
  async sendHourlyReport() {
    this.logger.log('Sending hourly report');
    try {
      const stats = await this.statsService.getHourlyStats();
      try {
        await this.botReportsService.sendHourlyReport(stats);
      } catch (error) {
        this.logger.error('Error sending hourly report to bot', error);
      }
    } catch (error) {
      this.logger.error('Error sending hourly report', error);
    }
  }

  // Monthly report (runs on the 1st at 00:00 for the previous completed calendar month)
  @Cron(CronExpression.EVERY_1ST_DAY_OF_MONTH_AT_MIDNIGHT, {
    name: 'sendMonthlyReport',
    timeZone: 'Europe/Kyiv',
  })
  async sendMonthlyReport(referenceDate: Date = new Date()) {
    const previousMonthDate = new Date(
      referenceDate.getFullYear(),
      referenceDate.getMonth() - 1,
      1,
    );
    const year = previousMonthDate.getFullYear();
    const month = previousMonthDate.getMonth();
    this.logger.log(
      `Sending monthly report for ${year}-${String(month + 1).padStart(2, '0')}`,
    );
    try {
      const stats = await this.statsService.getMonthlyReport(year, month);
      try {
        await this.botReportsService.sendMonthlyReport(stats);
      } catch (error) {
        this.logger.error('Error sending monthly report to bot', error);
      }
    } catch (error) {
      this.logger.error('Error sending monthly report', error);
    }
  }

  // Bookstore source-health smoke test (every 6 hours)
  @Cron('0 */6 * * *', {
    name: 'storeHealthSmokeTest',
    timeZone: 'Europe/Kyiv',
  })
  async runStoreHealthSmokeTest(options?: SmokeTestOptions) {
    if (!this.storeHealthService) {
      this.logger.warn(
        'StoreHealthService is not registered; skipping smoke test',
      );
      return null;
    }
    try {
      return await this.storeHealthService.runSmokeTest(options);
    } catch (error) {
      this.logger.error('Error running store health smoke test', error);
      return null;
    }
  }

  getLatestStoreHealthReport() {
    return this.storeHealthService?.getLatestReport() ?? null;
  }
}

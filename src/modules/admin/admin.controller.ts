import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import {
  type AdminHealthResponse,
  StoreHealthService,
} from '../health-check/store-health.service';
import { AdminExceptionFilter } from './filters/admin-exception.filter';
import { AdminAuthGuard } from './guards/admin-auth.guard';
import {
  AdminAnalyticsService,
  type AdminAnalyticsResponse,
} from './services/admin-analytics.service';
import {
  AdminBroadcastService,
  type BroadcastJobListResponse,
  type BroadcastJobResponse,
  type BroadcastPreviewResponse,
  type BroadcastSendAcceptedResponse,
} from './services/admin-broadcast.service';
import {
  AdminFeedbackService,
  type AdminFeedbackItem,
  type AdminFeedbackListResponse,
} from './services/admin-feedback.service';

@SkipThrottle()
@Controller('api/admin')
@UseGuards(AdminAuthGuard)
@UseFilters(AdminExceptionFilter)
export class AdminController {
  constructor(
    private readonly storeHealthService: StoreHealthService,
    private readonly analyticsService: AdminAnalyticsService,
    private readonly feedbackService: AdminFeedbackService,
    private readonly broadcastService: AdminBroadcastService,
  ) {}

  @Get('health')
  async getHealth(): Promise<AdminHealthResponse> {
    return this.storeHealthService.getAdminHealthSummary();
  }

  @Post('health/run')
  @HttpCode(HttpStatus.OK)
  async runHealthCheck(): Promise<AdminHealthResponse> {
    return this.storeHealthService.runAndGetAdminHealth();
  }

  @Get('analytics')
  async getAnalytics(
    @Query('range') range?: string,
  ): Promise<AdminAnalyticsResponse> {
    const parsedRange = this.analyticsService.parseRange(range);
    return this.analyticsService.getAnalytics(parsedRange);
  }

  @Get('feedback')
  async listFeedback(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('reviewed') reviewed?: string,
  ): Promise<AdminFeedbackListResponse> {
    const params = this.feedbackService.parseListQuery({
      page,
      limit,
      reviewed,
    });
    return this.feedbackService.listFeedback(params);
  }

  @Patch('feedback/:id')
  async updateFeedbackReviewed(
    @Param('id') id: string,
    @Body() body?: { reviewed?: unknown },
  ): Promise<AdminFeedbackItem> {
    return this.feedbackService.updateReviewed(id, body?.reviewed);
  }

  @Post('broadcast/preview')
  @HttpCode(HttpStatus.OK)
  async previewBroadcast(
    @Body() body?: { segment?: unknown },
  ): Promise<BroadcastPreviewResponse> {
    return this.broadcastService.preview(body?.segment);
  }

  @Post('broadcast/send')
  @HttpCode(HttpStatus.ACCEPTED)
  async sendBroadcast(
    @Body()
    body?: {
      segment?: unknown;
      message_text?: unknown;
      parse_mode?: unknown;
    },
  ): Promise<BroadcastSendAcceptedResponse> {
    return this.broadcastService.enqueueBroadcast({
      segment: body?.segment,
      message_text: body?.message_text,
      parse_mode: body?.parse_mode,
    });
  }

  @Get('broadcast')
  async listBroadcastJobs(): Promise<BroadcastJobListResponse> {
    return this.broadcastService.listJobs();
  }

  @Get('broadcast/:job_id')
  async getBroadcastJob(
    @Param('job_id') jobId: string,
  ): Promise<BroadcastJobResponse> {
    return this.broadcastService.getJob(jobId);
  }
}

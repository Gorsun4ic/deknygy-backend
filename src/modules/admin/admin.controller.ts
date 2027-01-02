import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  ServiceUnavailableException,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import {
  BooksService,
  type SearchAsUserResponse,
  type SearchPipelineDebugResponse,
} from '../books/books.service';
import {
  SearchSynonymsService,
  type SearchSynonymItem,
} from '../books/catalog/search-synonyms.service';
import {
  type AdminHealthResponse,
  StoreHealthService,
} from '../health-check/store-health.service';
import { AdminExceptionFilter } from './filters/admin-exception.filter';
import { AdminAuthGuard } from './guards/admin-auth.guard';
import {
  AdminAnalyticsService,
  type AdminAnalyticsResponse,
  type DailySearchesResponse,
  type FailedQueryLogItem,
  type QueryDistributionResponse,
} from './services/admin-analytics.service';
import {
  AdminBroadcastService,
  type BroadcastHistoryResponse,
  type BroadcastJobListResponse,
  type BroadcastJobResponse,
  type BroadcastPreviewResponse,
  type BroadcastSendAcceptedResponse,
} from './services/admin-broadcast.service';
import {
  AdminCatalogService,
  type AdminCacheClearResponse,
  type AuthorBackfillJobState,
  type AuthorBackfillStatusResponse,
  type AuthorDirectoryResponse,
  type CatalogAuthorAliasesUpdateResponse,
  type CatalogAuthorDetailResponse,
  type CatalogAuthorMergeResponse,
  type CatalogBookDetailResponse,
  type CatalogBookRefreshResponse,
  type CatalogSearchResponse,
} from './services/admin-catalog.service';
import {
  AdminFeedbackService,
  type AdminFeedbackItem,
  type AdminFeedbackListResponse,
  type AdminFeedbackReplyResponse,
} from './services/admin-feedback.service';
import { type DirectMessageResult } from './services/admin-telegram.service';
import {
  AdminUsersService,
  type AdminTopUserItem,
  type AdminUserFeedbacksResponse,
  type AdminUserLookupResponse,
  type AdminUserSearchesResponse,
} from './services/admin-users.service';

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
    private readonly usersService: AdminUsersService,
    @Optional() private readonly booksService?: BooksService,
    @Optional() private readonly synonymsService?: SearchSynonymsService,
    @Optional() private readonly catalogService?: AdminCatalogService,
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

  @Get('analytics/failed-queries')
  async getFailedQueries(
    @Query('days') days?: string,
    @Query('limit') limit?: string,
  ): Promise<FailedQueryLogItem[]> {
    const params = this.analyticsService.parseFailedQueriesParams({
      days,
      limit,
    });
    return this.analyticsService.getFailedQueries(params);
  }

  @Get('analytics/query-distribution')
  async getQueryDistribution(
    @Query('exclude_admin') excludeAdmin?: string,
  ): Promise<QueryDistributionResponse> {
    const parsedExcludeAdmin =
      this.analyticsService.parseExcludeAdmin(excludeAdmin);
    return this.analyticsService.getQueryDistribution(parsedExcludeAdmin);
  }

  @Get('analytics/daily-searches')
  async getDailySearches(
    @Query('date') date?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<DailySearchesResponse> {
    const params = this.analyticsService.parseDailySearchesParams({
      date,
      status,
      page,
      limit,
    });
    return this.analyticsService.getDailySearches(params);
  }

  @Post('search/debug')
  @HttpCode(HttpStatus.OK)
  async debugSearch(
    @Body()
    body?: {
      query?: unknown;
      force_refresh?: unknown;
      bypass_cache?: unknown;
    },
  ): Promise<SearchPipelineDebugResponse> {
    if (!this.booksService) {
      throw new ServiceUnavailableException('Search service is unavailable');
    }
    const bypassCache =
      body?.force_refresh === true || body?.bypass_cache === true;
    return bypassCache
      ? this.booksService.debugSearchPipeline(body?.query, {
          bypassCache: true,
        })
      : this.booksService.debugSearchPipeline(body?.query);
  }

  @Post('search/as-user')
  @HttpCode(HttpStatus.OK)
  async searchAsUser(
    @Body()
    body?: {
      query?: unknown;
      force_refresh?: unknown;
      bypass_cache?: unknown;
    },
  ): Promise<SearchAsUserResponse> {
    if (!this.booksService) {
      throw new ServiceUnavailableException('Search service is unavailable');
    }
    const bypassCache =
      body?.force_refresh === true || body?.bypass_cache === true;
    return bypassCache
      ? this.booksService.searchAsUser(body?.query, { bypassCache: true })
      : this.booksService.searchAsUser(body?.query);
  }

  @Get('synonyms')
  async listSynonyms(): Promise<SearchSynonymItem[]> {
    if (!this.synonymsService) {
      throw new ServiceUnavailableException('Synonyms service is unavailable');
    }
    return this.synonymsService.listSynonyms();
  }

  @Post('synonyms')
  @HttpCode(HttpStatus.OK)
  async createOrUpdateSynonym(
    @Body() body?: { source_term?: unknown; target_term?: unknown },
  ): Promise<SearchSynonymItem> {
    if (!this.synonymsService) {
      throw new ServiceUnavailableException('Synonyms service is unavailable');
    }
    return this.synonymsService.upsertSynonym(
      body?.source_term,
      body?.target_term,
    );
  }

  @Delete('synonyms/:id')
  async deleteSynonym(@Param('id') id: string): Promise<{ ok: true }> {
    if (!this.synonymsService) {
      throw new ServiceUnavailableException('Synonyms service is unavailable');
    }
    return this.synonymsService.deleteSynonym(id);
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

  @Post('feedback/:id/reply')
  @HttpCode(HttpStatus.OK)
  async replyToFeedback(
    @Param('id') id: string,
    @Body() body?: { text?: unknown },
  ): Promise<AdminFeedbackReplyResponse> {
    return this.feedbackService.replyToFeedback(id, body?.text);
  }

  @Get('users/top')
  async getTopUsers(
    @Query('limit') limit?: string,
    @Query('period') period?: string,
    @Query('exclude_admin') excludeAdmin?: string,
  ): Promise<AdminTopUserItem[]> {
    const params = this.usersService.parseTopUsersQuery({
      limit,
      period,
      exclude_admin: excludeAdmin,
    });
    return this.usersService.getTopUsers(params);
  }

  @Get('users/lookup')
  async lookupUser(@Query('q') q?: string): Promise<AdminUserLookupResponse> {
    return this.usersService.lookupUser(q);
  }

  @Get('users/:user_id/searches')
  async getUserSearches(
    @Param('user_id') userId: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<AdminUserSearchesResponse> {
    const params = this.usersService.parseSearchesQuery({ page, limit });
    return this.usersService.getUserSearches(userId, params);
  }

  @Get('users/:user_id/feedbacks')
  async getUserFeedbacks(
    @Param('user_id') userId: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<AdminUserFeedbacksResponse> {
    const params = this.usersService.parseFeedbacksQuery({ page, limit });
    return this.usersService.getUserFeedbacks(userId, params);
  }

  @Post('users/:user_id/message')
  @HttpCode(HttpStatus.OK)
  async sendUserMessage(
    @Param('user_id') userId: string,
    @Body() body?: { text?: unknown },
  ): Promise<DirectMessageResult> {
    return this.usersService.sendDirectMessage(userId, body?.text);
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

  @Get('broadcast/history')
  async getBroadcastHistory(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<BroadcastHistoryResponse> {
    const params = this.broadcastService.parseHistoryQuery({ page, limit });
    return this.broadcastService.getHistory(params);
  }

  @Get('broadcast/:job_id')
  async getBroadcastJob(
    @Param('job_id') jobId: string,
  ): Promise<BroadcastJobResponse> {
    return this.broadcastService.getJob(jobId);
  }

  @Get('catalog/search')
  async searchCatalog(
    @Query('q') q?: string,
    @Query('type') type?: string,
    @Query('filter') filter?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<CatalogSearchResponse> {
    if (!this.catalogService) {
      throw new ServiceUnavailableException('Catalog service is unavailable');
    }
    const params = this.catalogService.parseSearchQuery({
      q,
      type,
      filter,
      page,
      limit,
    });
    return this.catalogService.searchCatalog(params);
  }

  @Get('catalog/books/:id')
  async getCatalogBook(
    @Param('id') id: string,
  ): Promise<CatalogBookDetailResponse> {
    if (!this.catalogService) {
      throw new ServiceUnavailableException('Catalog service is unavailable');
    }
    return this.catalogService.getBookDetail(id);
  }

  @Post('catalog/books/:id/refresh')
  @HttpCode(HttpStatus.OK)
  async refreshCatalogBook(
    @Param('id') id: string,
  ): Promise<CatalogBookRefreshResponse> {
    if (!this.catalogService) {
      throw new ServiceUnavailableException('Catalog service is unavailable');
    }
    return this.catalogService.refreshBook(id);
  }

  @Post('catalog/authors/merge')
  @HttpCode(HttpStatus.OK)
  async mergeCatalogAuthors(
    @Body()
    body?: {
      source_author_id?: unknown;
      target_author_id?: unknown;
    },
  ): Promise<CatalogAuthorMergeResponse> {
    if (!this.catalogService) {
      throw new ServiceUnavailableException('Catalog service is unavailable');
    }
    return this.catalogService.mergeAuthors(
      body?.source_author_id,
      body?.target_author_id,
    );
  }

  @Get('catalog/authors/:id')
  async getCatalogAuthor(
    @Param('id') id: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<CatalogAuthorDetailResponse> {
    if (!this.catalogService) {
      throw new ServiceUnavailableException('Catalog service is unavailable');
    }
    const pagination = this.catalogService.parseAuthorDetailQuery({
      page,
      limit,
    });
    return this.catalogService.getAuthorDetail(id, pagination);
  }

  @Post('catalog/authors/:id/aliases')
  @HttpCode(HttpStatus.OK)
  async addCatalogAuthorAlias(
    @Param('id') id: string,
    @Body() body?: { alias?: unknown },
  ): Promise<CatalogAuthorAliasesUpdateResponse> {
    if (!this.catalogService) {
      throw new ServiceUnavailableException('Catalog service is unavailable');
    }
    return this.catalogService.addAuthorAlias(id, body?.alias);
  }

  @Get('authors')
  async listAuthorsDirectory(
    @Query('q') q?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sort') sort?: string,
  ): Promise<AuthorDirectoryResponse> {
    if (!this.catalogService) {
      throw new ServiceUnavailableException('Catalog service is unavailable');
    }
    const params = this.catalogService.parseAuthorDirectoryQuery({
      q,
      page,
      limit,
      sort,
    });
    return this.catalogService.listAuthorsDirectory(params);
  }

  @Get('authors/:id')
  async getAuthorById(
    @Param('id') id: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ): Promise<CatalogAuthorDetailResponse> {
    if (!this.catalogService) {
      throw new ServiceUnavailableException('Catalog service is unavailable');
    }
    const pagination = this.catalogService.parseAuthorDetailQuery({
      page,
      limit,
    });
    return this.catalogService.getAuthorDetail(id, pagination);
  }

  @Post('catalog/backfill-authors')
  @HttpCode(HttpStatus.ACCEPTED)
  startCatalogAuthorBackfill(
    @Body()
    body?: {
      include_search_logs?: unknown;
      clear_cache?: unknown;
    },
  ): AuthorBackfillJobState {
    if (!this.catalogService) {
      throw new ServiceUnavailableException('Catalog service is unavailable');
    }
    return this.catalogService.startAuthorBackfill(body);
  }

  @Get('catalog/backfill-authors')
  async getCatalogAuthorBackfillStatus(): Promise<AuthorBackfillStatusResponse> {
    if (!this.catalogService) {
      throw new ServiceUnavailableException('Catalog service is unavailable');
    }
    return this.catalogService.getAuthorBackfillStatus();
  }

  @Post('cache/clear')
  @HttpCode(HttpStatus.OK)
  async clearCache(
    @Body() body?: { scope?: unknown },
  ): Promise<AdminCacheClearResponse> {
    if (!this.catalogService) {
      throw new ServiceUnavailableException('Catalog service is unavailable');
    }
    return this.catalogService.clearSearchCache(body?.scope);
  }
}

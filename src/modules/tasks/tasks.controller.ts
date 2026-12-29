import { Controller, Get, Optional, Post, Query } from '@nestjs/common';
import { TasksService } from './tasks.service';
import { StoreCircuitBreakerService } from '../books/resilience/circuit-breaker.service';
import { ProxyPoolService } from '../common/http/proxy-pool.service';

@Controller('tasks')
export class TasksController {
  constructor(
    private readonly tasksService: TasksService,
    @Optional() private readonly circuitBreaker?: StoreCircuitBreakerService,
    @Optional() private readonly proxyPool?: ProxyPoolService,
  ) {}

  @Post('send-daily-report')
  async sendDailyReport() {
    return this.tasksService.sendDailyReport();
  }

  @Post('send-hourly-report')
  async sendHourlyReport() {
    return this.tasksService.sendHourlyReport();
  }

  @Post('send-monthly-report')
  async sendMonthlyReport() {
    return this.tasksService.sendMonthlyReport();
  }

  @Post('run-health-check')
  async runHealthCheck(
    @Query('full') full?: string,
    @Query('alerts') alerts?: string,
  ) {
    return this.tasksService.runStoreHealthSmokeTest({
      full: full === 'true',
      sendAlerts: alerts !== 'false',
    });
  }

  @Get('health-check/latest')
  getLatestHealthCheck() {
    return {
      report: this.tasksService.getLatestStoreHealthReport(),
      circuitBreakers: this.circuitBreaker?.getAllStatuses() ?? [],
      proxyPool: this.proxyPool?.getPoolStatus() ?? null,
    };
  }
}

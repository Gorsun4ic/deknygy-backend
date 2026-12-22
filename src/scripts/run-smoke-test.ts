import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { StoreHealthService } from '../modules/health-check/store-health.service';

async function main() {
  const args = new Set(process.argv.slice(2));
  const full = args.has('--full');
  const sendAlerts = !args.has('--no-alerts');

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });

  try {
    const healthService = app.get(StoreHealthService);
    const report = await healthService.runSmokeTest({
      full,
      sendAlerts,
    });

    console.log('\n=== Bookstore Source-Health Smoke Test Summary ===');
    console.log(
      `Run ID: ${report.runId} | Duration: ${report.durationMs}ms | Queries: ${report.queriesUsed.length}`,
    );
    console.log(
      `Healthy stores: ${report.healthyStores}/${report.totalStores} | Alerts sent: ${report.alertsSent}\n`,
    );

    for (const store of report.stores) {
      const flag = store.healthy ? 'OK  ' : 'FAIL';
      const errPct = (store.errorRate * 100).toFixed(0);
      console.log(
        `[${flag}] ${store.storeName.padEnd(14)} | results=${String(store.totalResults).padStart(4)} | errors=${store.failedQueries}/${store.queriesRun} (${errPct}%) | avg=${store.avgLatencyMs}ms | statuses=${JSON.stringify(store.statusCodes)}`,
      );
      if (!store.healthy) {
        console.log(`       Reasons: ${store.alertReasons.join('; ')}`);
        if (store.errorSnippet) {
          console.log(`       Error:   ${store.errorSnippet}`);
        }
      }
    }

    await app.close();
    process.exit(report.unhealthyStores.length > 0 ? 1 : 0);
  } catch (error) {
    console.error('Smoke test runner failed:', error);
    await app.close();
    process.exit(1);
  }
}

void main();

// Entry point: one process runs the API server and the metrics server.
// It also runs the queue dispatcher and the collector scheduler.
import { createServer } from 'node:http';
import type { Server } from 'node:http';

import { createApp, createMetricsApp } from './app';
import { EnvError, loadEnv } from './config/env';
import { createDb, pingDb } from './database/db';
import { createAccountsModule } from './modules/accounts';
import {
  createApiJsonPlugin,
  createCollectorModule,
  createWebsitePlugin,
  SiteLimiter,
} from './modules/collector';
import { createProcessorModule } from './modules/processor';
import { createSmtpMailer } from './shared/email/mailer';
import { createMetrics } from './shared/metrics/metrics';
import { DbQueue } from './shared/queue/db-queue';
import { logger } from './shared/utils/logger';

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, resolve);
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function main(): Promise<void> {
  const env = loadEnv();
  logger.level = env.LOG_LEVEL;

  const db = createDb({ connectionString: env.DATABASE_URL, max: env.DB_POOL_MAX });
  const metrics = createMetrics({ version: env.APP_VERSION, commit: env.GIT_COMMIT }, db);

  const queue = new DbQueue(db, metrics, {
    pollIntervalMs: env.QUEUE_POLL_INTERVAL_MS,
    concurrency: env.QUEUE_CONCURRENCY,
  });
  const mailer = createSmtpMailer({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    user: env.SMTP_USER,
    pass: env.SMTP_PASS,
    from: env.MAIL_FROM,
  });
  // Modules are created here with (db, queue) and subscribe their handlers before start().
  const accounts = createAccountsModule(db, {
    mailer,
    jwtSecret: env.JWT_SECRET,
    registry: metrics.registry,
  });
  createProcessorModule(db, { queue, registry: metrics.registry });
  const siteLimiter = new SiteLimiter();
  const collector = createCollectorModule(db, {
    jwtSecret: env.JWT_SECRET,
    queue,
    registry: metrics.registry,
    plugins: [
      createWebsitePlugin({ limiter: siteLimiter }),
      createApiJsonPlugin({ limiter: siteLimiter }),
    ],
    siteLimiter,
  });

  const apiHttp = createServer(
    createApp({
      env,
      metrics,
      checkDb: () => pingDb(db),
      apiRouters: [accounts.router, collector.router],
    }),
  );
  const metricsHttp = createServer(createMetricsApp(metrics));

  await listen(apiHttp, env.PORT);
  await listen(metricsHttp, env.METRICS_PORT);
  await queue.start();
  await collector.service.initMetrics();
  collector.scheduler.start();
  logger.info('server started', { port: env.PORT, metrics_port: env.METRICS_PORT });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info('shutting down', { signal });
    await Promise.all([close(apiHttp), close(metricsHttp)]);
    await collector.scheduler.stop();
    await queue.stop();
    await db.end();
    process.exit(0);
  };
  process.once('SIGTERM', (signal) => void shutdown(signal));
  process.once('SIGINT', (signal) => void shutdown(signal));
}

main().catch((error: unknown) => {
  if (error instanceof EnvError) {
    // The logger may not be set up yet; write the plain message so it is easy to read.
    process.stderr.write(`${error.message}\n`);
  } else {
    logger.error('start-up failed', { error });
  }
  process.exit(1);
});

// Entry point: one process runs the API server and the metrics server.
// It also runs the queue dispatcher and the collector scheduler.
import { createServer } from 'node:http';
import type { Server } from 'node:http';

import { createApp, createMetricsApp } from './app';
import { EnvError, loadEnv } from './config/env';
import { createDb, pingDb } from './database/db';
import { createAccountsModule } from './modules/accounts';
import { createAdminModule } from './modules/admin';
import {
  createApiJsonPlugin,
  createCollectorModule,
  createWebsitePlugin,
} from './modules/collector';
import { createMatcherModule } from './modules/matcher';
import { createNotifierModule } from './modules/notifier';
import { createProcessorModule } from './modules/processor';
import { createApiDocument } from './openapi';
import { CachedLlmClient } from './shared/ai/cache';
import { ClaudeClient } from './shared/ai/claude.client';
import { createOcrClient } from './shared/ai/ocr.client';
import { createSmtpMailer } from './shared/email/mailer';
import { SiteLimiter } from './shared/http/site-limiter';
import { createMetrics } from './shared/metrics/metrics';
import { DbQueue } from './shared/queue/db-queue';
import { S3ObjectStore } from './shared/storage/object-store';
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
  const store = new S3ObjectStore({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    encryption: env.S3_ENCRYPTION,
  });
  const siteLimiter = new SiteLimiter();
  if (!env.OCR_URL) logger.warn('OCR is off: OCR_URL is not set, scanned pages stay empty');
  if (!env.ANTHROPIC_API_KEY) logger.warn('AI is off: ANTHROPIC_API_KEY is not set');
  const processor = createProcessorModule(db, {
    queue,
    registry: metrics.registry,
    store,
    siteLimiter,
    ...(env.OCR_URL ? { ocr: createOcrClient(env.OCR_URL, metrics) } : {}),
    ...(env.ANTHROPIC_API_KEY
      ? {
          llm: new CachedLlmClient(
            new ClaudeClient({
              apiKey: env.ANTHROPIC_API_KEY,
              model: env.AI_MODEL,
              usdToInr: env.AI_USD_TO_INR,
              metrics,
            }),
            db,
            env.AI_MODEL,
          ),
        }
      : {}),
  });
  const matcher = createMatcherModule(db, {
    queue,
    registry: metrics.registry,
    jwtSecret: env.JWT_SECRET,
    tenders: processor.service,
  });
  const notifier = createNotifierModule(db, {
    queue,
    registry: metrics.registry,
    mailer,
    accounts: accounts.service,
    tenders: processor.service,
    matcher: matcher.service,
    webUrl: env.FRONTEND_ORIGIN.replace(/\/$/, ''),
    apiUrl: env.API_PUBLIC_URL.replace(/\/$/, ''),
    linkSecret: env.JWT_SECRET,
  });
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

  const admin = createAdminModule(db, {
    jwtSecret: env.JWT_SECRET,
    accounts: accounts.service,
    collector: collector.service,
    notifier: notifier.service,
  });

  const apiHttp = createServer(
    createApp({
      env,
      metrics,
      checkDb: () => pingDb(db),
      apiRouters: [
        accounts.router,
        collector.router,
        matcher.router,
        notifier.router,
        admin.router,
      ],
      apiDocument: createApiDocument(env.APP_VERSION),
    }),
  );
  const metricsHttp = createServer(createMetricsApp(metrics));

  await listen(apiHttp, env.PORT);
  await listen(metricsHttp, env.METRICS_PORT);
  // Without storage the API still works; document jobs are retried until it is back.
  await store
    .ensureBucket()
    .catch((error: unknown) => logger.error('object storage is not ready', { error }));
  await queue.start();
  await processor.service.openReadTenders();
  processor.housekeeping.start();
  notifier.digests.start();
  await collector.service.initMetrics();
  collector.scheduler.start();
  logger.info('server started', { port: env.PORT, metrics_port: env.METRICS_PORT });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info('shutting down', { signal });
    await Promise.all([close(apiHttp), close(metricsHttp)]);
    await collector.scheduler.stop();
    await processor.housekeeping.stop();
    await notifier.digests.stop();
    await queue.stop();
    store.close();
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

import type { Router } from 'express';
import type { Registry } from 'prom-client';

import type { Db } from '../../database/db';
import type { SiteLimiter } from '../../shared/http/site-limiter';
import type { Queue } from '../../shared/queue/queue';
import { logger } from '../../shared/utils/logger';
import { createCollectorMetrics } from './collector.metrics';
import { CollectorRepository } from './collector.repository';
import { createCollectorRouter } from './collector.router';
import { createScheduler } from './collector.scheduler';
import type { Scheduler } from './collector.scheduler';
import { CollectorService } from './collector.service';
import type { CollectorServiceDeps } from './collector.service';
import type { CollectorPlugin } from './plugins/plugin';
import { createPluginRegistry } from './plugins/registry';

export { collectorEndpoints } from './collector.openapi';
export type { CollectorService, Source } from './collector.service';
export type { CollectorPlugin, FetchResult, RawTender } from './plugins/plugin';
export { createApiJsonPlugin } from './plugins/api-json';
export { createWebsitePlugin } from './plugins/website';

export type CollectorModuleDeps = {
  jwtSecret: string;
  queue: Queue;
  registry: Registry;
  /** One plugin per source type (collector.md, Plugin Interface). */
  plugins: CollectorPlugin[];
  /** The limiter the plugins share; stopped with the scheduler so shutdown never waits for it. */
  siteLimiter?: SiteLimiter;
  /** Tick interval; only tests change it. */
  tickIntervalMs?: number;
} & Pick<CollectorServiceDeps, 'now' | 'sleep'>;

export type CollectorModule = { router: Router; service: CollectorService; scheduler: Scheduler };

/** Wires the collector module: repository -> service -> router, plus the scheduler. */
export function createCollectorModule(db: Db, deps: CollectorModuleDeps): CollectorModule {
  const repo = new CollectorRepository(db);
  const service = new CollectorService({
    db,
    repo,
    queue: deps.queue,
    plugins: createPluginRegistry(deps.plugins),
    metrics: createCollectorMetrics(deps.registry),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
  });
  const router = createCollectorRouter({ service, jwtSecret: deps.jwtSecret });
  const scheduler = createScheduler(
    () => service.tick(),
    () => {
      deps.siteLimiter?.stop();
      return service.stop();
    },
    (error) => logger.error('collector tick failed', { error }),
    deps.tickIntervalMs,
  );
  return { router, service, scheduler };
}

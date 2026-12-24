import type { Router } from 'express';
import type { Registry } from 'prom-client';

import type { Db } from '../../database/db';
import type { Queue } from '../../shared/queue/queue';
import { createMatcherMetrics } from './matcher.metrics';
import { MatcherRepository } from './matcher.repository';
import { createMatcherRouter } from './matcher.router';
import { MatcherService } from './matcher.service';
import type { MatcherServiceDeps } from './matcher.service';

export { matcherEndpoints } from './matcher.openapi';
export type { MatcherService } from './matcher.service';

export type MatcherModuleDeps = {
  queue: Queue;
  registry: Registry;
  jwtSecret: string;
} & Pick<MatcherServiceDeps, 'tenders' | 'now'>;
export type MatcherModule = { router: Router; service: MatcherService };

/** Wires the matcher module and subscribes its jobs. Call before queue.start(). */
export function createMatcherModule(db: Db, deps: MatcherModuleDeps): MatcherModule {
  const repo = new MatcherRepository(db);
  const service = new MatcherService({
    db,
    repo,
    queue: deps.queue,
    tenders: deps.tenders,
    metrics: createMatcherMetrics(deps.registry, () => repo.relevantRatio()),
    linkSecret: deps.jwtSecret,
    ...(deps.now ? { now: deps.now } : {}),
  });
  deps.queue.subscribe('tender.created', 'matcher', (job) => service.handleTender(job));
  deps.queue.subscribe('tender.amended', 'matcher', (job) => service.handleTender(job));
  deps.queue.subscribe('profile.saved', 'matcher', (job) => service.handleProfile(job));
  deps.queue.subscribe('feedback.received', 'matcher', (job) => service.handleProfile(job));
  return { router: createMatcherRouter({ service, jwtSecret: deps.jwtSecret }), service };
}

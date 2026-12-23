import type { Router } from 'express';
import type { Registry } from 'prom-client';

import type { Db } from '../../database/db';
import { createMatcherMetrics } from './matcher.metrics';
import { MatcherRepository } from './matcher.repository';
import { createMatcherRouter } from './matcher.router';
import { MatcherService } from './matcher.service';
import type { MatcherServiceDeps } from './matcher.service';

export type MatcherModuleDeps = {
  jwtSecret: string;
  registry: Registry;
  /** The processor's service. */
  tenders: MatcherServiceDeps['tenders'];
};

/** Wires the matcher module. It reads tenders only through the processor's service. */
export function createMatcherModule(db: Db, deps: MatcherModuleDeps): { router: Router } {
  const service = new MatcherService({
    repo: new MatcherRepository(db),
    metrics: createMatcherMetrics(deps.registry),
    tenders: deps.tenders,
  });
  return { router: createMatcherRouter({ service, jwtSecret: deps.jwtSecret }) };
}

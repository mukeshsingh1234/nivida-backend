import type { Router } from 'express';

import type { Db } from '../../database/db';
import { CollectorRepository } from './collector.repository';
import { createCollectorRouter } from './collector.router';
import { CollectorService } from './collector.service';
import type { CollectorServiceDeps } from './collector.service';

export type { CollectorService, Source } from './collector.service';

export type CollectorModuleDeps = { jwtSecret: string } & Pick<CollectorServiceDeps, 'now'>;

export type CollectorModule = { router: Router; service: CollectorService };

/** Wires the collector module: repository -> service -> router. */
export function createCollectorModule(db: Db, deps: CollectorModuleDeps): CollectorModule {
  const repo = new CollectorRepository(db);
  const service = new CollectorService({ repo, ...(deps.now ? { now: deps.now } : {}) });
  const router = createCollectorRouter({ service, jwtSecret: deps.jwtSecret });
  return { router, service };
}

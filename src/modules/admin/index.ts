import type { Router } from 'express';

import type { Db } from '../../database/db';
import { QueueRepository } from '../../shared/queue/queue.repository';
import { createAdminRouter } from './admin.router';
import { AdminService } from './admin.service';
import type { AdminServiceDeps } from './admin.service';

export { adminEndpoints } from './admin.openapi';
export type AdminModuleDeps = Omit<AdminServiceDeps, 'jobs'> & { jwtSecret: string };

/** Wires the admin pages that look across modules: failed jobs and the summary numbers. */
export function createAdminModule(
  db: Db,
  { jwtSecret, ...deps }: AdminModuleDeps,
): { router: Router } {
  const service = new AdminService({ ...deps, jobs: new QueueRepository(db) });
  return { router: createAdminRouter(service, jwtSecret) };
}

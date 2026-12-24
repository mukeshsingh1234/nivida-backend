import { Router } from 'express';

import { requireAdmin, requireAuth } from '../../shared/middleware/auth';
import { validate } from '../../shared/middleware/validate-request';
import { toIsoUtc } from '../../shared/utils/time';
import {
  createSourceSchema,
  runsQuerySchema,
  sourceIdParamsSchema,
  updateSourceSchema,
} from './collector.schemas';
import type {
  CreateSourceInput,
  RunBody,
  RunsPage,
  RunsQuery,
  SourceBody,
  SourceIdParams,
  SourceList,
  UpdateSourceInput,
} from './collector.schemas';
import type { CollectionRun, CollectorService, Source } from './collector.service';

const iso = (date: Date | null) => (date ? toIsoUtc(date) : null);

/** One source as in api-contracts.md (Admin, Sources). */
const sourceBody = (source: Source): SourceBody => ({
  id: source.id,
  name: source.name,
  type: source.type,
  base_url: source.baseUrl,
  schedule: source.schedule,
  settings: source.settings,
  status: source.active ? 'active' : 'paused',
  next_run_at: iso(source.nextRunAt),
  last_success_at: iso(source.lastSuccessAt),
  last_run: source.lastRun,
});

const runBody = (run: CollectionRun): RunBody => ({
  id: run.id,
  started_at: toIsoUtc(run.startedAt),
  finished_at: toIsoUtc(run.finishedAt),
  status: run.status,
  detail: run.detail,
  found: run.found,
  new: run.new,
  error: run.error,
});

export type CollectorRouterDeps = { service: CollectorService; jwtSecret: string };

/** /admin/sources (api-contracts.md, Admin). Every route needs role = admin. */
export function createCollectorRouter({ service, jwtSecret }: CollectorRouterDeps): Router {
  const router = Router();
  const admin = [requireAuth(jwtSecret), requireAdmin()];

  router.get('/admin/sources', ...admin, async (_req, res, next) => {
    const result = await service.listSources();
    result.match(
      (sources) => res.json({ items: sources.map(sourceBody) } satisfies SourceList),
      next,
    );
  });

  router.post(
    '/admin/sources',
    ...admin,
    validate({ body: createSourceSchema }),
    async (req, res, next) => {
      const result = await service.createSource(req.body as CreateSourceInput);
      result.match((source) => res.status(201).json(sourceBody(source)), next);
    },
  );

  router.patch(
    '/admin/sources/:id',
    ...admin,
    validate({ params: sourceIdParamsSchema, body: updateSourceSchema }),
    async (req, res, next) => {
      const { id } = req.params as unknown as SourceIdParams;
      const { status } = req.body as UpdateSourceInput;
      const result = await service.setSourceStatus(id, status);
      result.match((source) => res.json(sourceBody(source)), next);
    },
  );

  router.get(
    '/admin/sources/:id/runs',
    ...admin,
    validate({ params: sourceIdParamsSchema, query: runsQuerySchema }),
    async (req, res, next) => {
      const { id } = req.params as unknown as SourceIdParams;
      const { limit, cursor } = req.query as unknown as RunsQuery;
      const result = await service.listRuns(id, limit, cursor);
      result.match(
        ({ items, nextCursor }) =>
          res.json({ items: items.map(runBody), next_cursor: nextCursor } satisfies RunsPage),
        next,
      );
    },
  );

  return router;
}

import { Router } from 'express';

import { requireAdmin, requireAuth } from '../../shared/middleware/auth';
import { validate } from '../../shared/middleware/validate-request';
import { toIsoUtc } from '../../shared/utils/time';
import { deadJobsQuerySchema, jobParamsSchema } from './admin.schemas';
import type {
  AdminMetricsBody,
  DeadJobsQuery,
  FailedJobList,
  JobParams,
  ReplayResult,
} from './admin.schemas';
import type { AdminService } from './admin.service';

/** /admin/dlq and /admin/metrics (api-contracts.md, Admin). */
export function createAdminRouter(service: AdminService, jwtSecret: string): Router {
  const router = Router();
  const admin = [requireAuth(jwtSecret), requireAdmin()];

  router.get(
    '/admin/dlq',
    ...admin,
    validate({ query: deadJobsQuerySchema }),
    async (req, res, next) => {
      const { topic } = req.query as unknown as DeadJobsQuery;
      const result = await service.listDeadJobs(topic);
      result.match(
        (jobs) =>
          res.json({
            items: jobs.map((job) => ({
              id: job.id,
              topic: job.topic,
              attempts: job.attempts,
              last_error: job.lastError,
              failed_at: toIsoUtc(job.failedAt),
            })),
          } satisfies FailedJobList),
        next,
      );
    },
  );

  router.post(
    '/admin/dlq/:id/replay',
    ...admin,
    validate({ params: jobParamsSchema }),
    async (req, res, next) => {
      const { id } = req.params as unknown as JobParams;
      const result = await service.replay(id);
      result.match(
        () => res.status(202).json({ id, status: 'pending' } satisfies ReplayResult),
        next,
      );
    },
  );

  router.get('/admin/metrics', ...admin, async (_req, res, next) => {
    const result = await service.metrics();
    result.match(
      (m) =>
        res.json({
          users: m.users,
          alerts_sent_24h: m.alertsSent24h,
          alert_failure_rate_24h: Math.round(m.alertFailureRate24h * 1000) / 1000,
          queue_pending: m.queuePending,
          dead_jobs: m.deadJobs,
          sources_failing: m.sourcesFailing,
          // The cost is only a Prometheus counter so far, which does not know "today".
          ai_cost_today_rupees: null,
        } satisfies AdminMetricsBody),
      next,
    );
  });

  return router;
}

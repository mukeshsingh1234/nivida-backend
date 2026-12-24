import { z } from 'zod';

const ID_MESSAGE = 'Id must be a positive whole number.';

export const deadJobsQuerySchema = z.object({ topic: z.string().min(1).max(100).optional() });
export const jobParamsSchema = z.object({
  id: z.coerce
    .number({ error: ID_MESSAGE })
    .int(ID_MESSAGE)
    .positive(ID_MESSAGE)
    .max(Number.MAX_SAFE_INTEGER, ID_MESSAGE),
});

export type DeadJobsQuery = z.infer<typeof deadJobsQuerySchema>;
export type JobParams = z.infer<typeof jobParamsSchema>;

// Response bodies. The router's bodies are checked against these types.

const count = z.number().int();

export const failedJobSchema = z
  .object({
    id: count,
    topic: z.string(),
    attempts: count,
    last_error: z.string().nullable(),
    failed_at: z.iso.datetime(),
  })
  .meta({ id: 'FailedJob' });
export const failedJobListSchema = z
  .object({ items: z.array(failedJobSchema) })
  .meta({ id: 'FailedJobList' });
export const replayResultSchema = z
  .object({ id: count, status: z.literal('pending') })
  .meta({ id: 'ReplayResult' });
export const adminMetricsSchema = z
  .object({
    users: count,
    alerts_sent_24h: count,
    alert_failure_rate_24h: z.number().describe('0 to 1.'),
    queue_pending: count,
    dead_jobs: count,
    sources_failing: z.array(z.string()).describe('Names of sources.'),
    ai_cost_today_rupees: z.number().nullable().describe('null until the cost is stored per day.'),
  })
  .meta({ id: 'AdminMetrics' });

export type FailedJobList = z.infer<typeof failedJobListSchema>;
export type ReplayResult = z.infer<typeof replayResultSchema>;
export type AdminMetricsBody = z.infer<typeof adminMetricsSchema>;

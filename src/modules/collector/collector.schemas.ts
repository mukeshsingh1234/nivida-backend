import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

// Messages are the ones in api-contracts.md (Admin, Sources). Changing a schema changes the API.

const SCHEDULE_MESSAGE = 'schedule must be a valid cron expression.';
const ID_MESSAGE = 'Id must be a positive whole number.';

/** True for a standard 5-field cron expression (minute hour day month weekday), read in UTC. */
export function isValidSchedule(schedule: string): boolean {
  if (schedule.split(/\s+/).length !== 5) return false;
  try {
    CronExpressionParser.parse(schedule, { tz: 'UTC' });
    return true;
  } catch {
    return false;
  }
}

export const createSourceSchema = z.object({
  name: z
    .string({ error: 'Enter a source name.' })
    .trim()
    .min(1, 'Enter a source name.')
    .max(120, 'Name can be at most 120 characters.'),
  type: z.enum(['website', 'api_json'], { error: 'type must be website or api_json.' }),
  base_url: z
    .url({ protocol: /^https?$/, error: 'base_url must be an http or https URL.' })
    .max(500, 'base_url can be at most 500 characters.'),
  schedule: z
    .string({ error: SCHEDULE_MESSAGE })
    .trim()
    .max(50, SCHEDULE_MESSAGE)
    .refine(isValidSchedule, SCHEDULE_MESSAGE),
  settings: z.record(z.string(), z.unknown(), { error: 'settings must be an object.' }).default({}),
});

export const updateSourceSchema = z.object({
  status: z.enum(['active', 'paused'], { error: 'status must be active or paused.' }),
});

export const sourceIdParamsSchema = z.object({
  id: z.coerce.number({ error: ID_MESSAGE }).int(ID_MESSAGE).positive(ID_MESSAGE),
});

/** ?limit=20&cursor=<next_cursor> (api-contracts.md, Common rules). */
export const runsQuerySchema = z.object({
  limit: z.coerce
    .number({ error: 'limit must be between 1 and 50.' })
    .int('limit must be between 1 and 50.')
    .min(1, 'limit must be between 1 and 50.')
    .max(50, 'limit must be between 1 and 50.')
    .default(20),
  cursor: z.string().min(1).optional(),
});

export type CreateSourceInput = z.infer<typeof createSourceSchema>;
export type UpdateSourceInput = z.infer<typeof updateSourceSchema>;
export type SourceIdParams = z.infer<typeof sourceIdParamsSchema>;
export type RunsQuery = z.infer<typeof runsQuerySchema>;

// Response bodies. The router's bodies are checked against these types.

const nullableTime = z.iso.datetime().nullable();
const count = z.number().int();
const runStatus = z.enum(['ok', 'failed', 'blocked', 'layout_changed']).meta({ id: 'RunStatus' });

export const sourceSchema = z
  .object({
    id: count,
    name: z.string(),
    type: z.enum(['website', 'api_json', 'rss', 'browser']),
    base_url: z.string(),
    schedule: z.string().describe('5-field cron, UTC.'),
    settings: z.record(z.string(), z.unknown()),
    status: z.enum(['active', 'paused']),
    next_run_at: nullableTime.describe('null while paused.'),
    last_success_at: nullableTime,
    last_run: z.object({ status: runStatus, found: count, new: count }).nullable(),
  })
  .meta({ id: 'Source' });
export const sourceListSchema = z
  .object({ items: z.array(sourceSchema) })
  .meta({ id: 'SourceList' });

export const runSchema = z
  .object({
    id: count,
    started_at: z.iso.datetime(),
    finished_at: z.iso.datetime(),
    status: runStatus,
    detail: z
      .enum(['ok', 'rate_limited', 'js_required', 'blocked', 'captcha', 'layout_changed', 'error'])
      .nullable(),
    found: count,
    new: count,
    error: z.string().nullable(),
  })
  .meta({ id: 'Run' });
export const runsPageSchema = z
  .object({ items: z.array(runSchema), next_cursor: z.string().nullable() })
  .meta({ id: 'RunsPage' });

export type SourceBody = z.infer<typeof sourceSchema>;
export type SourceList = z.infer<typeof sourceListSchema>;
export type RunBody = z.infer<typeof runSchema>;
export type RunsPage = z.infer<typeof runsPageSchema>;

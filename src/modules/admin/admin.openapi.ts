import type { Endpoint } from '../../shared/utils/openapi';
import {
  adminMetricsSchema,
  deadJobsQuerySchema,
  failedJobListSchema,
  jobParamsSchema,
  replayResultSchema,
} from './admin.schemas';

/** The endpoints of admin.router.ts for the OpenAPI document. */
export const adminEndpoints: Endpoint[] = [
  {
    method: 'get',
    path: '/admin/dlq',
    summary: 'Failed jobs, newest first',
    auth: 'admin',
    query: deadJobsQuerySchema,
    response: { status: 200, schema: failedJobListSchema },
  },
  {
    method: 'post',
    path: '/admin/dlq/{id}/replay',
    summary: 'Put a failed job back in the queue',
    auth: 'admin',
    params: jobParamsSchema,
    response: { status: 202, schema: replayResultSchema },
    errors: ['NOT_FOUND', 'JOB_NOT_DEAD'],
  },
  {
    method: 'get',
    path: '/admin/metrics',
    summary: 'Summary numbers',
    auth: 'admin',
    response: { status: 200, schema: adminMetricsSchema },
  },
];

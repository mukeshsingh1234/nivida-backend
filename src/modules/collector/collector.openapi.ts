import type { Endpoint } from '../../shared/utils/openapi';
import {
  createSourceSchema,
  runsPageSchema,
  runsQuerySchema,
  sourceIdParamsSchema,
  sourceListSchema,
  sourceSchema,
  updateSourceSchema,
} from './collector.schemas';

/** The endpoints of collector.router.ts for the OpenAPI document. */
export const collectorEndpoints: Endpoint[] = [
  {
    method: 'get',
    path: '/admin/sources',
    summary: 'All portal sources',
    auth: 'admin',
    response: { status: 200, schema: sourceListSchema },
  },
  {
    method: 'post',
    path: '/admin/sources',
    summary: 'Add a source',
    auth: 'admin',
    body: createSourceSchema.meta({ id: 'CreateSourceInput' }),
    response: { status: 201, schema: sourceSchema },
    errors: ['SOURCE_NAME_TAKEN'],
  },
  {
    method: 'patch',
    path: '/admin/sources/{id}',
    summary: 'Pause a source or turn it on again',
    auth: 'admin',
    params: sourceIdParamsSchema,
    body: updateSourceSchema.meta({ id: 'UpdateSourceInput' }),
    response: { status: 200, schema: sourceSchema },
    errors: ['NOT_FOUND'],
  },
  {
    method: 'get',
    path: '/admin/sources/{id}/runs',
    summary: 'Runs of a source, newest first',
    auth: 'admin',
    params: sourceIdParamsSchema,
    query: runsQuerySchema,
    response: { status: 200, schema: runsPageSchema },
    errors: ['NOT_FOUND'],
  },
];

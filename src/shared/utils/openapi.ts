import { z } from 'zod';

import { ERROR_CODES } from './errors';
import type { ErrorCode } from './errors';

/** One endpoint of the API. Each module lists its own in <module>.openapi.ts. */
export type Endpoint = {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** Below /api/v1, with parameters in braces: /tenders/{id}. */
  path: string;
  summary: string;
  auth: 'public' | 'user' | 'admin';
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** Without a schema the answer has no body. */
  response: { status: 200 | 201 | 202 | 204; schema?: z.ZodType };
  /** Besides those every endpoint of its kind has: 401, 403, 422 and 500. */
  errors?: ErrorCode[];
};

type JsonSchema = Record<string, unknown>;

const errorSchema = z
  .object({
    error: z.object({
      code: z.enum(Object.keys(ERROR_CODES) as [ErrorCode, ...ErrorCode[]]),
      message: z.string().describe('Safe to show to the user as it is.'),
      details: z
        .array(z.object({ field: z.string(), message: z.string() }))
        .optional()
        .describe('One entry per field; only with VALIDATION_ERROR.'),
      request_id: z.string(),
    }),
  })
  .meta({ id: 'Error' });

const DESCRIPTIONS = { 200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No content' } as const;

/** Builds the OpenAPI 3.1 document. Schemas with a meta id become components. */
export function buildOpenApi(endpoints: Endpoint[], version: string): JsonSchema {
  const components: Record<string, JsonSchema> = {};

  const toSchema = (schema: z.ZodType, io: 'input' | 'output'): JsonSchema => {
    const json = z.toJSONSchema(schema, {
      io,
      override: ({ jsonSchema }) => {
        // Clients must accept fields that are added later.
        if (jsonSchema.additionalProperties === false) delete jsonSchema.additionalProperties;
        // The format says it; the pattern of a date is 300 characters long.
        if (jsonSchema.format) delete jsonSchema.pattern;
      },
    });
    const { $defs = {}, ...rest } = JSON.parse(
      JSON.stringify(json).replaceAll('#/$defs/', '#/components/schemas/'),
    ) as JsonSchema & { $defs?: Record<string, JsonSchema> };
    delete rest.$schema;
    Object.assign(components, $defs);
    return rest;
  };
  const content = (schema: z.ZodType, io: 'input' | 'output') => ({
    'application/json': { schema: toSchema(schema, io) },
  });
  const parameters = (schema: z.ZodObject | undefined, place: 'path' | 'query') => {
    if (!schema) return [];
    const { properties = {}, required = [] } = toSchema(schema, 'input') as {
      properties?: Record<string, JsonSchema>;
      required?: string[];
    };
    return Object.entries(properties).map(([name, property]) => ({
      name,
      in: place,
      required: place === 'path' || required.includes(name),
      schema: property,
    }));
  };

  const errorResponses = (endpoint: Endpoint) => {
    const { auth, params, query, body, errors = [] } = endpoint;
    const codes = new Set<ErrorCode>([
      ...(auth === 'public' ? [] : (['UNAUTHENTICATED'] as const)),
      ...(auth === 'admin' ? (['FORBIDDEN'] as const) : []),
      ...(params || query || body ? (['VALIDATION_ERROR'] as const) : []),
      ...errors,
      'INTERNAL_ERROR',
    ]);
    const byStatus = new Map<number, ErrorCode[]>();
    for (const code of codes) {
      const { status } = ERROR_CODES[code];
      byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
    }
    return [...byStatus].map(([status, names]) => [
      String(status),
      { description: names.join(', '), content: content(errorSchema, 'output') },
    ]);
  };

  const paths: Record<string, JsonSchema> = {};
  for (const endpoint of endpoints) {
    const { method, path, summary, auth, params, query, body, response } = endpoint;
    const allParameters = [...parameters(params, 'path'), ...parameters(query, 'query')];
    (paths[path] ??= {})[method] = {
      summary,
      tags: [path.split('/')[1]],
      security: auth === 'public' ? [] : [{ session: [] }],
      ...(allParameters.length > 0 ? { parameters: allParameters } : {}),
      ...(body
        ? {
            requestBody: {
              required: !body.safeParse({}).success,
              content: content(body, 'input'),
            },
          }
        : {}),
      responses: {
        [response.status]: {
          description: DESCRIPTIONS[response.status],
          ...(response.schema ? { content: content(response.schema, 'output') } : {}),
        },
        ...(Object.fromEntries(errorResponses(endpoint)) as JsonSchema),
      },
    };
  }

  return {
    openapi: '3.1.0',
    info: { title: 'Nivida API', version },
    servers: [{ url: '/api/v1' }],
    paths,
    components: {
      schemas: components,
      securitySchemes: { session: { type: 'apiKey', in: 'cookie', name: 'nv_session' } },
    },
  };
}

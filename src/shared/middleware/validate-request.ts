import type { RequestHandler } from 'express';
import type { z } from 'zod';

import { ValidationError } from '../utils/errors';
import type { FieldError } from '../utils/errors';

export type RequestSchemas = {
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
};

type Part = keyof RequestSchemas;
const PARTS: Part[] = ['params', 'query', 'body'];

function toFieldErrors(part: Part, error: z.ZodError): FieldError[] {
  return error.issues.map((issue) => ({
    field: issue.path.length > 0 ? issue.path.join('.') : part,
    message: issue.message,
  }));
}

/**
 * Validates params, query and body with zod and replaces them with the parsed values, so
 * handlers get typed, coerced input. All problems of all parts are returned together as
 * 422 VALIDATION_ERROR with one entry per field in details.
 */
export function validate(schemas: RequestSchemas): RequestHandler {
  return (req, _res, next) => {
    const details: FieldError[] = [];
    const parsed: Partial<Record<Part, unknown>> = {};
    for (const part of PARTS) {
      const schema = schemas[part];
      if (!schema) continue;
      const result = schema.safeParse(req[part] ?? {});
      if (result.success) parsed[part] = result.data;
      else details.push(...toFieldErrors(part, result.error));
    }
    if (details.length > 0) {
      next(new ValidationError(details));
      return;
    }
    if ('body' in parsed) req.body = parsed.body;
    if ('params' in parsed) req.params = parsed.params as typeof req.params;
    // In Express 5 req.query is a getter, so it is redefined instead of assigned.
    if ('query' in parsed) {
      Object.defineProperty(req, 'query', { value: parsed.query, writable: true });
    }
    next();
  };
}

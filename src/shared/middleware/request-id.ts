import { randomBytes } from 'node:crypto';
import type { RequestHandler } from 'express';

import '../../types/express';
import { runWithLogContext } from '../utils/logger';

export const REQUEST_ID_HEADER = 'X-Request-Id';

/** A new id like req_8f2c1a7d9b3e40a1. An X-Request-Id sent by the client is not trusted. */
export function newRequestId(): string {
  return `req_${randomBytes(8).toString('hex')}`;
}

/** First middleware: gives the request an id and puts it in the X-Request-Id response header. */
export function requestId(): RequestHandler {
  return (_req, res, next) => {
    const id = newRequestId();
    res.locals.requestId = id;
    res.setHeader(REQUEST_ID_HEADER, id);
    next();
  };
}

/**
 * Attaches the request id to the log context for everything that runs after it. Mounted after
 * the body parsers, because stream callbacks in the parsers lose the async context.
 */
export function requestLogContext(): RequestHandler {
  return (_req, res, next) => {
    runWithLogContext({ request_id: res.locals.requestId }, next);
  };
}

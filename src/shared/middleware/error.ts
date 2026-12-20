import type { ErrorRequestHandler, RequestHandler } from 'express';

import '../../types/express';
import { AppError, ERROR_CODES, NotFoundError, isAppError } from '../utils/errors';
import type { FieldError } from '../utils/errors';
import { logger } from '../utils/logger';

export type ErrorBody = {
  error: { code: string; message: string; details?: FieldError[]; request_id: string };
};

/** Errors from express.json(): malformed JSON or a body over the size limit. */
type BodyParserError = Error & { type?: string; status?: number };

function fromBodyParser(error: BodyParserError): AppError | undefined {
  if (error.type === 'entity.parse.failed' || error.type === 'entity.too.large') {
    return new AppError('VALIDATION_ERROR', { cause: error });
  }
  return undefined;
}

/** Last route: anything not matched is 404 NOT_FOUND. */
export function notFound(): RequestHandler {
  return (_req, _res, next) => next(new NotFoundError());
}

/**
 * The only place that builds error responses. AppErrors are sent with their code, message and
 * details; anything else is logged with the request id and answered with a plain 500.
 */
export function errorHandler(): ErrorRequestHandler {
  return (error: unknown, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const requestId = res.locals.requestId;
    const appError = isAppError(error) ? error : fromBodyParser(error as BodyParserError);

    if (!appError) {
      logger.error('unhandled error', {
        request_id: requestId,
        method: req.method,
        path: req.path,
        error,
      });
      const body: ErrorBody = {
        error: {
          code: 'INTERNAL_ERROR',
          message: ERROR_CODES.INTERNAL_ERROR.message,
          request_id: requestId,
        },
      };
      res.status(500).json(body);
      return;
    }

    logger.debug('request failed', { request_id: requestId, code: appError.code });
    if (appError.retryAfterSeconds !== undefined) {
      res.setHeader('Retry-After', String(appError.retryAfterSeconds));
    }
    const body: ErrorBody = {
      error: {
        code: appError.code,
        message: appError.message,
        ...(appError.details ? { details: appError.details } : {}),
        request_id: requestId,
      },
    };
    res.status(appError.status).json(body);
  };
}

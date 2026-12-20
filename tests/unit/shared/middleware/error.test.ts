import express from 'express';
import request from 'supertest';

import { errorHandler, notFound } from '../../../../src/shared/middleware/error';
import { requestId } from '../../../../src/shared/middleware/request-id';
import { AppError, ERROR_CODES } from '../../../../src/shared/utils/errors';
import type { ErrorCode } from '../../../../src/shared/utils/errors';
import { silenceLogger } from '../../../helpers/silence-logger';

silenceLogger();

/** A tiny app whose only route fails with the given error. */
function appFailingWith(error: unknown) {
  const app = express();
  app.use(requestId());
  app.use(express.json({ limit: '1kb' }));
  app.post('/boom', (_req, _res, next) => next(error));
  app.get('/boom', (_req, _res, next) => next(error));
  app.use(notFound());
  app.use(errorHandler());
  return app;
}

const codes = Object.keys(ERROR_CODES) as ErrorCode[];

describe('errorHandler', () => {
  it.each(codes.filter((code) => code !== 'INTERNAL_ERROR'))(
    'sends %s with its status, code and message',
    async (code) => {
      const res = await request(appFailingWith(new AppError(code))).get('/boom');
      expect(res.status).toBe(ERROR_CODES[code].status);
      expect(res.body).toEqual({
        error: {
          code,
          message: ERROR_CODES[code].message,
          request_id: res.headers['x-request-id'],
        },
      });
    },
  );

  it('puts the same request id in the header and the body', async () => {
    const res = await request(appFailingWith(new AppError('FORBIDDEN'))).get('/boom');
    expect(res.headers['x-request-id']).toMatch(/^req_[0-9a-f]{16}$/);
    expect(res.body.error.request_id).toBe(res.headers['x-request-id']);
  });

  it('sends details for validation errors', async () => {
    const details = [{ field: 'email', message: 'Enter a valid email address.' }];
    const res = await request(appFailingWith(new AppError('VALIDATION_ERROR', { details }))).get(
      '/boom',
    );
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual(details);
  });

  it('sets Retry-After when the error has one', async () => {
    const res = await request(
      appFailingWith(new AppError('RATE_LIMITED', { retryAfterSeconds: 60 })),
    ).get('/boom');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('60');
  });

  it('hides everything about an unexpected error behind a plain 500', async () => {
    const secret = new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2');
    const res = await request(appFailingWith(secret)).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Something went wrong on our side. Please try again in a few minutes.',
        request_id: res.headers['x-request-id'],
      },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|hunter2|stack/);
  });

  it('treats a thrown non-Error value as a 500 too', async () => {
    const res = await request(appFailingWith('just a string')).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });

  it('answers malformed JSON with 422 VALIDATION_ERROR', async () => {
    const res = await request(appFailingWith(new Error('not reached')))
      .post('/boom')
      .set('Content-Type', 'application/json')
      .send('{"email":');
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details).toBeUndefined();
  });

  it('answers a body over the size limit with 422 VALIDATION_ERROR', async () => {
    const res = await request(appFailingWith(new Error('not reached')))
      .post('/boom')
      .send({ text: 'x'.repeat(2048) });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('notFound', () => {
  it('answers an unknown route with 404 NOT_FOUND', async () => {
    const res = await request(appFailingWith(new Error('unused'))).get('/no-such-route');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({
      code: 'NOT_FOUND',
      message: "We couldn't find what you were looking for.",
    });
  });
});

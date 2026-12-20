import express from 'express';
import request from 'supertest';

import { errorHandler } from '../../../../src/shared/middleware/error';
import { createRateLimit } from '../../../../src/shared/middleware/rate-limit';
import { requestId } from '../../../../src/shared/middleware/request-id';

function appWithLimit(message?: string) {
  const app = express();
  app.use(requestId());
  app.get(
    '/limited',
    createRateLimit({ windowMs: 60_000, limit: 2, ...(message ? { message } : {}) }),
    (_req, res) => {
      res.json({ ok: true });
    },
  );
  app.use(errorHandler());
  return app;
}

describe('createRateLimit', () => {
  it('lets requests through up to the limit, then answers 429 RATE_LIMITED', async () => {
    const app = appWithLimit();
    expect((await request(app).get('/limited')).status).toBe(200);
    expect((await request(app).get('/limited')).status).toBe(200);
    const res = await request(app).get('/limited');
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({
      code: 'RATE_LIMITED',
      message: 'Too many requests. Please wait a minute and try again.',
    });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(60);
  });

  it('uses the endpoint message when one is given', async () => {
    const app = appWithLimit('Too many codes requested. Try again after an hour.');
    await request(app).get('/limited');
    await request(app).get('/limited');
    const res = await request(app).get('/limited');
    expect(res.body.error.message).toBe('Too many codes requested. Try again after an hour.');
  });
});

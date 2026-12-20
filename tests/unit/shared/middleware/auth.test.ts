import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';

import { requireAuth } from '../../../../src/shared/middleware/auth';
import { errorHandler } from '../../../../src/shared/middleware/error';
import { requestId } from '../../../../src/shared/middleware/request-id';

const app = express();
app.use(requestId());
app.use(cookieParser());
app.get('/private', requireAuth(), (_req, res) => {
  res.json({ token: res.locals.sessionToken });
});
app.use(errorHandler());

describe('requireAuth (stub)', () => {
  it('answers 401 UNAUTHENTICATED without the nv_session cookie', async () => {
    const res = await request(app).get('/private');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({
      code: 'UNAUTHENTICATED',
      message: 'Please sign in to continue.',
    });
  });

  it('answers 401 when the cookie is empty', async () => {
    const res = await request(app).get('/private').set('Cookie', 'nv_session=');
    expect(res.status).toBe(401);
  });

  it('passes the request on and keeps the token when the cookie is present', async () => {
    const res = await request(app).get('/private').set('Cookie', 'nv_session=abc.def.ghi');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ token: 'abc.def.ghi' });
  });
});

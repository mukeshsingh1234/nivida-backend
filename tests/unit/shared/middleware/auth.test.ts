import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import { requireAdmin, requireAuth } from '../../../../src/shared/middleware/auth';
import { errorHandler } from '../../../../src/shared/middleware/error';
import { requestId } from '../../../../src/shared/middleware/request-id';
import { signSessionToken } from '../../../../src/shared/utils/session-token';

const SECRET = 'unit-test-secret-that-is-at-least-32-chars';

const app = express();
app.use(requestId());
app.use(cookieParser());
app.get('/private', requireAuth(SECRET), (_req, res) => {
  res.json({ user: res.locals.user });
});
app.get('/admin', requireAuth(SECRET), requireAdmin(), (_req, res) => {
  res.json({ ok: true });
});
app.use(errorHandler());

const cookie = (token: string) => `nv_session=${token}`;

describe('requireAuth', () => {
  it('answers 401 UNAUTHENTICATED without the nv_session cookie', async () => {
    const res = await request(app).get('/private');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({
      code: 'UNAUTHENTICATED',
      message: 'Please sign in to continue.',
    });
  });

  it('puts the user from a valid token on res.locals.user', async () => {
    const token = signSessionToken({ id: 812, role: 'user' }, SECRET);
    const res = await request(app).get('/private').set('Cookie', cookie(token));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: { id: 812, role: 'user' } });
  });

  it.each([
    ['an empty cookie', ''],
    ['a token that is not a JWT', 'abc.def.ghi'],
    [
      'a token signed with another secret',
      signSessionToken({ id: 1, role: 'user' }, 'x'.repeat(40)),
    ],
    [
      'an expired token',
      jwt.sign({ role: 'user', exp: Math.floor(Date.now() / 1000) - 10 }, SECRET, { subject: '1' }),
    ],
    ['a token without a subject', jwt.sign({ role: 'user' }, SECRET)],
    ['a token with an unknown role', jwt.sign({ role: 'root' }, SECRET, { subject: '1' })],
    [
      'a token using another algorithm',
      jwt.sign({ role: 'admin' }, SECRET, { subject: '1', algorithm: 'HS512' }),
    ],
  ])('answers 401 for %s', async (_name, token) => {
    const res = await request(app).get('/private').set('Cookie', cookie(token));
    expect(res.status).toBe(401);
  });
});

describe('requireAdmin', () => {
  it('answers 403 FORBIDDEN for a normal user', async () => {
    const token = signSessionToken({ id: 1, role: 'user' }, SECRET);
    const res = await request(app).get('/admin').set('Cookie', cookie(token));
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: 'FORBIDDEN',
      message: "You don't have access to this page.",
    });
  });

  it('lets an admin through', async () => {
    const token = signSessionToken({ id: 2, role: 'admin' }, SECRET);
    const res = await request(app).get('/admin').set('Cookie', cookie(token));
    expect(res.status).toBe(200);
  });

  it('answers 401 before 403 when nobody is signed in', async () => {
    expect((await request(app).get('/admin')).status).toBe(401);
  });
});

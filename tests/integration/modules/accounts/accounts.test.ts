import { join } from 'node:path';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import request from 'supertest';

import { createApp } from '../../../../src/app';
import { createDb, pingDb } from '../../../../src/database/db';
import type { Db } from '../../../../src/database/db';
import { runMigrations } from '../../../../src/database/migrator';
import { createAccountsModule } from '../../../../src/modules/accounts';
import { createMetrics } from '../../../../src/shared/metrics/metrics';
import type { Metrics } from '../../../../src/shared/metrics/metrics';
import { FakeMailer } from '../../../helpers/fake-mailer';
import { startPostgres } from '../../../helpers/postgres';
import { silenceLogger } from '../../../helpers/silence-logger';

silenceLogger();

const SECRET = 'integration-test-secret-at-least-32-chars';
const EMAIL = 'owner@sharmabuilders.in';

let container: StartedPostgreSqlContainer;
let db: Db;
let mailer: FakeMailer;
let metrics: Metrics;

beforeAll(async () => {
  container = await startPostgres();
  db = createDb({ connectionString: container.getConnectionUri(), max: 5 });
  await runMigrations(db, join(__dirname, '../../../../src/database/migrations'));
}, 120_000);

afterAll(async () => {
  await db?.end();
  await container?.stop();
});

beforeEach(async () => {
  await db.query('TRUNCATE users, otp_codes, alert_channels RESTART IDENTITY CASCADE');
});

/** A fresh app (and fresh rate-limit counters) on the real database. */
function makeApp() {
  mailer = new FakeMailer();
  metrics = createMetrics({ version: 't', commit: 't' });
  const accounts = createAccountsModule(db, {
    mailer,
    jwtSecret: SECRET,
    registry: metrics.registry,
    otpHashRounds: 4,
  });
  return createApp({
    env: { FRONTEND_ORIGIN: 'http://localhost:3000', JSON_BODY_LIMIT: '100kb', APP_VERSION: 't' },
    metrics,
    checkDb: () => pingDb(db),
    apiRouters: [accounts.router],
  });
}

const api = (path: string) => `/api/v1${path}`;

/** Requests a code and verifies it; returns the Set-Cookie header. */
async function signIn(app: ReturnType<typeof makeApp>, email = EMAIL) {
  await request(app).post(api('/auth/otp/request')).send({ email }).expect(202);
  const res = await request(app)
    .post(api('/auth/otp/verify'))
    .send({ email, code: mailer.lastCodeFor(email) })
    .expect(200);
  const cookie = res.headers['set-cookie'] as unknown as string[];
  return { res, cookie };
}

describe('login flow', () => {
  it('request code -> verify -> GET /me -> PATCH /me -> logout', async () => {
    const app = makeApp();

    const requested = await request(app)
      .post(api('/auth/otp/request'))
      .send({ email: ' Owner@SharmaBuilders.in ' });
    expect(requested.status).toBe(202);
    expect(requested.body).toEqual({
      message: 'If this email can sign in, we have sent a 6-digit code.',
      expires_in: 600,
    });
    expect(mailer.sent[0]?.to).toBe(EMAIL);

    const verified = await request(app)
      .post(api('/auth/otp/verify'))
      .send({ email: EMAIL, code: mailer.lastCodeFor(EMAIL) });
    expect(verified.status).toBe(200);
    expect(verified.body).toEqual({
      user: { id: 1, email: EMAIL, name: null, role: 'user' },
      is_new: true,
    });
    const cookie = verified.headers['set-cookie'] as unknown as string[];
    expect(cookie[0]).toMatch(/^nv_session=[^;]+;/);
    expect(cookie[0]).toMatch(/Max-Age=604800/);
    expect(cookie[0]).toMatch(/HttpOnly/);
    expect(cookie[0]).toMatch(/Secure/);
    expect(cookie[0]).toMatch(/SameSite=Lax/);

    const me = await request(app).get(api('/me')).set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(me.body).toEqual({
      id: 1,
      email: EMAIL,
      name: null,
      phone: null,
      role: 'user',
      created_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
    });

    const patched = await request(app)
      .patch(api('/me'))
      .set('Cookie', cookie)
      .send({ name: 'Rakesh Sharma', phone: '98765 43210' });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ name: 'Rakesh Sharma', phone: '+919876543210' });
    expect((await request(app).get(api('/me')).set('Cookie', cookie)).body).toMatchObject({
      name: 'Rakesh Sharma',
      phone: '+919876543210',
    });

    const logout = await request(app).post(api('/auth/logout')).set('Cookie', cookie);
    expect(logout.status).toBe(204);
    const cleared = (logout.headers['set-cookie'] as unknown as string[])[0];
    expect(cleared).toMatch(/^nv_session=;/);
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);

    const metricsText = await metrics.registry.metrics();
    expect(metricsText).toContain('nivida_otp_requests_total{outcome="sent"} 1');
    expect(metricsText).toContain('nivida_logins_total{outcome="success"} 1');
  });

  it('signs a returning user in with is_new = false and the same id', async () => {
    const app = makeApp();
    await signIn(app);
    const { res } = await signIn(app);
    expect(res.body).toMatchObject({ user: { id: 1 }, is_new: false });
    const { rows } = await db.query('SELECT count(*)::int AS n FROM users');
    expect(rows[0]).toEqual({ n: 1 });
  });

  it('treats email case as the same account (citext)', async () => {
    const app = makeApp();
    await signIn(app, EMAIL);
    await db.query("UPDATE users SET email = 'Owner@SharmaBuilders.in'");
    const { res } = await signIn(app, EMAIL);
    expect(res.body).toMatchObject({ user: { id: 1 }, is_new: false });
  });

  it('stores the code hashed and deletes it after login', async () => {
    const app = makeApp();
    await request(app).post(api('/auth/otp/request')).send({ email: EMAIL });
    const code = mailer.lastCodeFor(EMAIL);
    const { rows } = await db.query<{ code_hash: string }>('SELECT code_hash FROM otp_codes');
    expect(rows[0]?.code_hash).toMatch(/^\$2[aby]\$/);
    expect(rows[0]?.code_hash).not.toContain(code);

    await request(app).post(api('/auth/otp/verify')).send({ email: EMAIL, code }).expect(200);
    expect((await db.query('SELECT 1 FROM otp_codes')).rowCount).toBe(0);
  });
});

describe('POST /auth/otp/verify errors', () => {
  it('answers 400 OTP_INVALID for a wrong code and sets no cookie', async () => {
    const app = makeApp();
    await request(app).post(api('/auth/otp/request')).send({ email: EMAIL });
    const res = await request(app)
      .post(api('/auth/otp/verify'))
      .send({ email: EMAIL, code: '000000' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'OTP_INVALID',
      message: 'The code is wrong or has expired. Request a new one.',
    });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('answers 429 OTP_LOCKED after 5 wrong codes, even for the right code', async () => {
    const app = makeApp();
    await request(app).post(api('/auth/otp/request')).send({ email: EMAIL });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app)
        .post(api('/auth/otp/verify'))
        .send({ email: EMAIL, code: '000000' });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([400, 400, 400, 400, 429]);
    const res = await request(app)
      .post(api('/auth/otp/verify'))
      .send({ email: EMAIL, code: mailer.lastCodeFor(EMAIL) });
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({
      code: 'OTP_LOCKED',
      message: 'Too many wrong codes. Try again in 15 minutes.',
    });
    const { rows } = await db.query<{ locked: boolean }>(
      "SELECT locked_until > now() + interval '14 minutes' AS locked FROM otp_codes",
    );
    expect(rows[0]).toEqual({ locked: true });
  });

  it('answers 422 with the A.3 message for a bad code', async () => {
    const res = await request(makeApp())
      .post(api('/auth/otp/verify'))
      .send({ email: EMAIL, code: '12' });
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([
      { field: 'code', message: 'The code must be 6 digits.' },
    ]);
  });

  it('counts concurrent wrong codes correctly (row lock)', async () => {
    const app = makeApp();
    await request(app).post(api('/auth/otp/request')).send({ email: EMAIL });
    await Promise.all(
      [1, 2, 3].map(() =>
        request(app).post(api('/auth/otp/verify')).send({ email: EMAIL, code: '000000' }),
      ),
    );
    const { rows } = await db.query('SELECT failed_attempts FROM otp_codes');
    expect(rows[0]).toEqual({ failed_attempts: 3 });
  });
});

describe('POST /auth/otp/request limits', () => {
  it('allows 5 codes per email per hour, then 429 RATE_LIMITED with Retry-After', async () => {
    const app = makeApp();
    for (let i = 0; i < 5; i += 1) {
      await request(app).post(api('/auth/otp/request')).send({ email: EMAIL }).expect(202);
    }
    const res = await request(app)
      .post(api('/auth/otp/request'))
      .send({ email: 'OWNER@sharmabuilders.in' });
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({
      code: 'RATE_LIMITED',
      message: 'Too many codes requested. Try again after an hour.',
    });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(3500);
    expect(mailer.sent).toHaveLength(5);
    // Another email from the same IP still works.
    await request(app).post(api('/auth/otp/request')).send({ email: 'b@example.com' }).expect(202);
    expect(await metrics.registry.metrics()).toContain(
      'nivida_otp_requests_total{outcome="rate_limited"} 1',
    );
  });

  it('allows 20 codes per IP per hour', async () => {
    const app = makeApp();
    for (let i = 0; i < 20; i += 1) {
      await request(app)
        .post(api('/auth/otp/request'))
        .send({ email: `u${i}@example.com` })
        .expect(202);
    }
    const res = await request(app)
      .post(api('/auth/otp/request'))
      .send({ email: 'u99@example.com' });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });

  it('answers 422 for a bad email without sending anything', async () => {
    const app = makeApp();
    const res = await request(app).post(api('/auth/otp/request')).send({ email: 'nope' });
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([
      { field: 'email', message: 'Enter a valid email address.' },
    ]);
    expect(mailer.sent).toHaveLength(0);
  });

  it('answers 500 without details when the email cannot be sent', async () => {
    const app = makeApp();
    mailer.failNext = true;
    const res = await request(app).post(api('/auth/otp/request')).send({ email: EMAIL });
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('SMTP');
  });
});

describe('/me and /auth/logout need a session', () => {
  it.each([
    ['GET', '/me'],
    ['PATCH', '/me'],
    ['POST', '/auth/logout'],
  ])('%s %s answers 401 UNAUTHENTICATED without the cookie', async (method, path) => {
    const app = makeApp();
    const res = await request(app)[method.toLowerCase() as 'get' | 'patch' | 'post'](api(path));
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('answers 401 when the user was deleted', async () => {
    const app = makeApp();
    const { cookie } = await signIn(app);
    await db.query('DELETE FROM users');
    expect((await request(app).get(api('/me')).set('Cookie', cookie)).status).toBe(401);
  });

  it('answers 409 PHONE_TAKEN when another user has the number', async () => {
    const app = makeApp();
    const first = await signIn(app, 'a@example.com');
    await request(app)
      .patch(api('/me'))
      .set('Cookie', first.cookie)
      .send({ phone: '+919876543210' })
      .expect(200);
    const second = await signIn(app, 'b@example.com');
    const res = await request(app)
      .patch(api('/me'))
      .set('Cookie', second.cookie)
      .send({ phone: '9876543210' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'PHONE_TAKEN',
      message: 'This mobile number is already used by another account.',
    });
  });

  it('answers 422 with the A.3 message for a bad phone', async () => {
    const app = makeApp();
    const { cookie } = await signIn(app);
    const res = await request(app).patch(api('/me')).set('Cookie', cookie).send({ phone: '12345' });
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([
      { field: 'phone', message: 'Enter a 10-digit mobile number.' },
    ]);
  });
});

describe('alert channels', () => {
  /** Inserts a channel by SQL; POST /me/channels is not built yet. */
  async function addChannel(
    userId: number,
    fields: { type?: string; address?: string; verified?: boolean; enabled?: boolean } = {},
  ): Promise<number> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO alert_channels (user_id, type, address, verified, enabled)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [
        userId,
        fields.type ?? 'email',
        fields.address ?? EMAIL,
        fields.verified ?? true,
        fields.enabled ?? fields.verified ?? true,
      ],
    );
    return Number(rows[0]?.id);
  }

  it('GET /me/channels returns unsubscribed_at and unsubscribed_via (null while on)', async () => {
    const app = makeApp();
    const { cookie, res: login } = await signIn(app);
    const userId = login.body.user.id as number;
    const id = await addChannel(userId);
    await addChannel(userId, { type: 'whatsapp', address: '+919876543210', verified: false });

    const res = await request(app).get(api('/me/channels')).set('Cookie', cookie).expect(200);
    expect(res.body).toEqual({
      items: [
        {
          id,
          type: 'email',
          address: EMAIL,
          verified: true,
          enabled: true,
          timing: 'instant',
          unsubscribed_at: null,
          unsubscribed_via: null,
        },
        {
          id: id + 1,
          type: 'whatsapp',
          address: '+919876543210',
          verified: false,
          enabled: false,
          timing: 'instant',
          unsubscribed_at: null,
          unsubscribed_via: null,
        },
      ],
    });
  });

  it('PATCH turns a channel off and on again', async () => {
    const app = makeApp();
    const { cookie, res: login } = await signIn(app);
    const id = await addChannel(login.body.user.id as number, {
      type: 'whatsapp',
      address: '+919876543210',
    });

    const off = await request(app)
      .patch(api(`/me/channels/${id}`))
      .set('Cookie', cookie)
      .send({ enabled: false })
      .expect(200);
    expect(off.body).toEqual({
      id,
      type: 'whatsapp',
      verified: true,
      enabled: false,
      timing: 'instant',
      unsubscribed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
      unsubscribed_via: 'settings',
    });

    const list = await request(app).get(api('/me/channels')).set('Cookie', cookie).expect(200);
    expect(list.body.items[0]).toMatchObject({
      enabled: false,
      unsubscribed_at: off.body.unsubscribed_at,
      unsubscribed_via: 'settings',
    });

    const on = await request(app)
      .patch(api(`/me/channels/${id}`))
      .set('Cookie', cookie)
      .send({ enabled: true })
      .expect(200);
    expect(on.body).toMatchObject({ enabled: true, unsubscribed_at: null, unsubscribed_via: null });
  });

  it('changes when alerts come, alone or together with the switch', async () => {
    const app = makeApp();
    const { cookie, res: login } = await signIn(app);
    const id = await addChannel(login.body.user.id as number);
    const patch = (body: object) =>
      request(app)
        .patch(api(`/me/channels/${id}`))
        .set('Cookie', cookie)
        .send(body);
    expect((await patch({ timing: 'daily' })).body).toMatchObject({
      enabled: true,
      timing: 'daily',
    });
    expect((await patch({ enabled: false, timing: 'instant' })).body).toMatchObject({
      enabled: false,
      timing: 'instant',
    });
    const list = await request(app).get(api('/me/channels')).set('Cookie', cookie).expect(200);
    expect(list.body.items[0].timing).toBe('instant');
    for (const [body, message] of [
      [{}, 'Send enabled, timing or both.'],
      [{ timing: 'weekly' }, 'timing must be instant or daily.'],
    ] as const) {
      const res = await patch(body);
      expect([res.status, res.body.error.details[0].message]).toEqual([422, message]);
    }
    const other = await signIn(app, 'b@example.com');
    await request(app)
      .patch(api(`/me/channels/${id}`))
      .set('Cookie', other.cookie)
      .send({ timing: 'daily' })
      .expect(404);
  });

  it('turning off twice keeps the first unsubscribe time', async () => {
    const app = makeApp();
    const { cookie, res: login } = await signIn(app);
    const id = await addChannel(login.body.user.id as number);
    const patch = () =>
      request(app)
        .patch(api(`/me/channels/${id}`))
        .set('Cookie', cookie)
        .send({ enabled: false })
        .expect(200);
    const first = await patch();
    await db.query("UPDATE alert_channels SET unsubscribed_at = '2026-12-01T00:00:00Z'");
    const second = await patch();
    expect(first.body.unsubscribed_via).toBe('settings');
    expect(second.body.unsubscribed_at).toBe('2026-12-01T00:00:00Z');
  });

  it("answers 404 NOT_FOUND for another user's channel and leaves it on", async () => {
    const app = makeApp();
    const owner = await signIn(app, 'a@example.com');
    const id = await addChannel(owner.res.body.user.id as number);
    const other = await signIn(app, 'b@example.com');
    const res = await request(app)
      .patch(api(`/me/channels/${id}`))
      .set('Cookie', other.cookie)
      .send({ enabled: false });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({
      code: 'NOT_FOUND',
      message: "We couldn't find what you were looking for.",
    });
    const { rows } = await db.query<{ enabled: boolean }>('SELECT enabled FROM alert_channels');
    expect(rows[0]?.enabled).toBe(true);
  });

  it('answers 404 for an unknown channel id', async () => {
    const app = makeApp();
    const { cookie } = await signIn(app);
    const res = await request(app)
      .patch(api('/me/channels/999'))
      .set('Cookie', cookie)
      .send({ enabled: false });
    expect(res.status).toBe(404);
  });

  it('answers 422 when an unverified channel is turned on', async () => {
    const app = makeApp();
    const { cookie, res: login } = await signIn(app);
    const id = await addChannel(login.body.user.id as number, { verified: false });
    const res = await request(app)
      .patch(api(`/me/channels/${id}`))
      .set('Cookie', cookie)
      .send({ enabled: true });
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([
      { field: 'enabled', message: 'Verify this channel before turning alerts on.' },
    ]);
  });

  it('answers 422 for a bad body or id', async () => {
    const app = makeApp();
    const { cookie } = await signIn(app);
    const res = await request(app)
      .patch(api('/me/channels/abc'))
      .set('Cookie', cookie)
      .send({ enabled: 'no' });
    expect(res.status).toBe(422);
    const details = res.body.error.details as { field: string }[];
    expect(details.map((d) => d.field)).toEqual(['id', 'enabled']);
  });

  it.each([
    ['GET', '/me/channels'],
    ['PATCH', '/me/channels/1'],
  ])('%s %s answers 401 without the cookie', async (method, path) => {
    const app = makeApp();
    const res = await request(app)[method.toLowerCase() as 'get' | 'patch'](api(path));
    expect(res.status).toBe(401);
  });

  it('accountsService.unsubscribeChannel works without a session and is idempotent', async () => {
    const app = makeApp();
    const { res: login } = await signIn(app);
    const id = await addChannel(login.body.user.id as number);
    const accounts = createAccountsModule(db, {
      mailer,
      jwtSecret: SECRET,
      registry: createMetrics({ version: 't', commit: 't' }).registry,
    });
    const first = await accounts.service.unsubscribeChannel(id, 'list_header');
    const second = await accounts.service.unsubscribeChannel(id, 'link');
    expect(first._unsafeUnwrap()).toMatchObject({ enabled: false, unsubscribedVia: 'list_header' });
    expect(second._unsafeUnwrap().unsubscribedAt).toEqual(first._unsafeUnwrap().unsubscribedAt);
    expect(second._unsafeUnwrap().unsubscribedVia).toBe('list_header');

    const unknown = await accounts.service.unsubscribeChannel(id + 100, 'link');
    expect(unknown._unsafeUnwrapErr().code).toBe('UNSUBSCRIBE_LINK_INVALID');
  });

  it('the database refuses an enabled channel that is not verified', async () => {
    const app = makeApp();
    const { res: login } = await signIn(app);
    await expect(
      addChannel(login.body.user.id as number, { verified: false, enabled: true }),
    ).rejects.toThrow(/check constraint/);
  });
});

describe('adding and verifying a channel', () => {
  const ADDRESS = 'alerts@sharmabuilders.in';
  const add = (app: ReturnType<typeof makeApp>, cookie: string[], body: object) =>
    request(app).post(api('/me/channels')).set('Cookie', cookie).send(body);
  const verify = (app: ReturnType<typeof makeApp>, cookie: string[], code: string, id = 1) =>
    request(app)
      .post(api(`/me/channels/${id}/verify`))
      .set('Cookie', cookie)
      .send({ code });

  it('sends a code, turns the channel on with it, and removes the channel', async () => {
    const app = makeApp();
    const { cookie } = await signIn(app);
    const added = await add(app, cookie, { type: 'email', address: ` ${ADDRESS.toUpperCase()} ` });
    expect(added.status).toBe(201);
    expect(added.body).toEqual({ id: 1, type: 'email', verified: false, enabled: false });

    const verified = await verify(app, cookie, mailer.lastCodeFor(ADDRESS));
    expect(verified.body).toEqual({ id: 1, verified: true, enabled: true });
    const again = await add(app, cookie, { type: 'email', address: 'x@example.com' });
    expect([again.status, again.body.error.code]).toEqual([409, 'CHANNEL_EXISTS']);

    const remove = () => request(app).delete(api('/me/channels/1')).set('Cookie', cookie);
    await remove().expect(204);
    await remove().expect(404);
  });

  it('adding an unverified channel again corrects the address and replaces the code', async () => {
    const app = makeApp();
    const { cookie } = await signIn(app);
    await add(app, cookie, { type: 'email', address: 'typo@example.com' }).expect(201);
    const second = await add(app, cookie, { type: 'email', address: ADDRESS }).expect(201);
    expect(second.body.id).toBe(1);
    await verify(app, cookie, mailer.lastCodeFor(ADDRESS)).expect(200);
    const list = await request(app).get(api('/me/channels')).set('Cookie', cookie);
    expect(list.body.items).toMatchObject([{ address: ADDRESS, verified: true }]);
  });

  it('refuses a wrong code, an old code and any code after 5 wrong ones', async () => {
    const app = makeApp();
    const { cookie } = await signIn(app);
    await add(app, cookie, { type: 'email', address: ADDRESS }).expect(201);
    const right = mailer.lastCodeFor(ADDRESS);
    const wrong = right === '000000' ? '111111' : '000000';

    await db.query(`UPDATE alert_channels SET code_expires_at = now() - interval '1 second'`);
    expect((await verify(app, cookie, right)).body.error.code).toBe('CHANNEL_CODE_INVALID');
    await db.query(`UPDATE alert_channels SET code_expires_at = now() + interval '1 minute'`);
    for (let i = 0; i < 5; i += 1) await verify(app, cookie, wrong).expect(400);
    await verify(app, cookie, right).expect(400);
  });

  it("does not reach another user's channel", async () => {
    const app = makeApp();
    const { cookie } = await signIn(app);
    await add(app, cookie, { type: 'email', address: ADDRESS }).expect(201);
    const code = mailer.lastCodeFor(ADDRESS);
    const other = await signIn(app, 'other@example.com');
    await verify(app, other.cookie, code).expect(404);
    await request(app).delete(api('/me/channels/1')).set('Cookie', other.cookie).expect(404);
  });

  it('checks the address, and says that WhatsApp is not ready', async () => {
    const app = makeApp();
    const { cookie } = await signIn(app);
    const details = async (body: object) =>
      (await add(app, cookie, body)).body.error.details as unknown;
    expect(await details({ type: 'email', address: 'x' })).toEqual([
      { field: 'address', message: 'Enter a valid email address.' },
    ]);
    expect(await details({ type: 'whatsapp', address: '12' })).toEqual([
      { field: 'address', message: 'Enter a valid WhatsApp number.' },
    ]);
    expect(await details({ type: 'whatsapp', address: '9876543210' })).toEqual([
      { field: 'type', message: 'WhatsApp alerts are not available yet. Choose email.' },
    ]);
    expect(await details({ type: 'sms' })).toMatchObject([{ field: 'type' }]);
  });

  it('allows 5 codes per user per hour', async () => {
    const app = makeApp();
    const { cookie } = await signIn(app);
    const body = { type: 'email', address: ADDRESS };
    for (let i = 0; i < 5; i += 1) await add(app, cookie, body).expect(201);
    await add(app, cookie, body).expect(429);
  });
});

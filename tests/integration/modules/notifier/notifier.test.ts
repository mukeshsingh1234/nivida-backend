import { join } from 'node:path';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import request from 'supertest';

import { createApp } from '../../../../src/app';
import { createDb, pingDb } from '../../../../src/database/db';
import type { Db } from '../../../../src/database/db';
import { runMigrations } from '../../../../src/database/migrator';
import { createAccountsModule } from '../../../../src/modules/accounts';
import { createAdminModule } from '../../../../src/modules/admin';
import { createNotifierModule } from '../../../../src/modules/notifier';
import type { TenderView } from '../../../../src/modules/processor';
import type { EmailMessage } from '../../../../src/shared/email/mailer';
import { createMetrics } from '../../../../src/shared/metrics/metrics';
import { DbQueue } from '../../../../src/shared/queue/db-queue';
import { signSessionToken } from '../../../../src/shared/utils/session-token';
import { startPostgres } from '../../../helpers/postgres';
import { silenceLogger } from '../../../helpers/silence-logger';

silenceLogger();

const SECRET = 'integration-test-secret-at-least-32-chars';
const OFFICE = 'office@sharmabuilders.in';

let container: StartedPostgreSqlContainer;
let db: Db;
let app: ReturnType<typeof createApp>;
let notifier: ReturnType<typeof createNotifierModule>;
let scrape: () => Promise<string>;
let mails: EmailMessage[];
let failWith: object | undefined;
let tender: TenderView | undefined;
/** Tenders besides the first one. */
let others: TenderView[];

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
  await db.query('TRUNCATE users, sources, tenders, queue_jobs RESTART IDENTITY CASCADE');
  await db.query(
    `INSERT INTO users (email, role) VALUES ('a@example.com', 'user'), ('admin@example.com', 'admin')`,
  );
  await db.query(
    `INSERT INTO alert_channels (user_id, type, address, verified, enabled)
     VALUES (1, 'email', $1, true, true), (1, 'whatsapp', '+919876543210', true, true)`,
    [OFFICE],
  );
  await db.query(
    `INSERT INTO sources (name, type, base_url, schedule)
     VALUES ('uk', 'website', 'https://uktenders.gov.in', '0 * * * *')`,
  );
  await db.query(
    `INSERT INTO tenders (source_id, external_id, fingerprint, title, organisation, status)
     VALUES (1, 'T1', repeat('a', 64), 'RCC road', 'PWD', 'open')`,
  );
  mails = [];
  failWith = undefined;
  others = [];
  tender = {
    id: 1,
    title: 'RCC road',
    department: 'PWD Uttarakhand',
    value: 2_400_000,
    closingAt: new Date(Date.now() + 86_400_000),
    status: 'open',
    openedAt: new Date(Date.now() - 60_000),
  } as TenderView;

  const metrics = createMetrics({ version: 't', commit: 't' });
  scrape = () => metrics.registry.metrics();
  const queue = new DbQueue(db, metrics, { pollIntervalMs: 60_000, concurrency: 1 });
  const mailer = {
    send: (mail: EmailMessage) => {
      if (failWith)
        return Promise.reject(Object.assign(new Error('mail server said no'), failWith));
      mails.push(mail);
      return Promise.resolve();
    },
  };
  const accounts = createAccountsModule(db, {
    mailer,
    registry: metrics.registry,
    jwtSecret: SECRET,
  });
  notifier = createNotifierModule(db, {
    queue,
    registry: metrics.registry,
    mailer,
    accounts: accounts.service,
    tenders: {
      findTenders: (ids) =>
        Promise.resolve(
          [...(tender ? [tender] : []), ...others].filter(({ id }) => ids.includes(id)),
        ),
      findChange: (_id, version) =>
        Promise.resolve(
          version > 1 ? { at: new Date(), change: `change of version ${version}` } : undefined,
        ),
    },
    matcher: { feedbackToken: ({ relevant }) => (relevant ? 'yes' : 'no') },
    webUrl: 'https://app.test',
    apiUrl: 'https://api.test',
    linkSecret: SECRET,
  });
  const admin = createAdminModule(db, {
    jwtSecret: SECRET,
    accounts: accounts.service,
    collector: { listSources: async () => (await import('neverthrow')).ok([]) },
    notifier: notifier.service,
  });
  app = createApp({
    env: { FRONTEND_ORIGIN: 'http://localhost:3000', JSON_BODY_LIMIT: '100kb', APP_VERSION: 't' },
    metrics,
    checkDb: () => pingDb(db),
    apiRouters: [accounts.router, notifier.router, admin.router],
  });
});

const alert = (attempt = 1, payload: object = {}) =>
  notifier.service.handleMatch({
    payload: {
      correlation_id: 'c1',
      user_id: 1,
      tender_id: 1,
      reasons: ['Road'],
      kind: 'new',
      ...payload,
    },
    attempt,
  });
const rows = async () =>
  (
    await db.query(
      'SELECT channel_type, status, attempts, last_error FROM notifications ORDER BY id',
    )
  ).rows as Record<string, unknown>[];
const channel = async (id: number) =>
  (await db.query('SELECT enabled, unsubscribed_via FROM alert_channels WHERE id = $1', [id]))
    .rows[0] as unknown;
const token = async () => {
  await alert();
  return /\/u\/(\S+)/.exec(mails[0]!.text)![1]!;
};

describe('alerts', () => {
  it('emails the user once, however often the job runs', async () => {
    expect((await alert()).isOk()).toBe(true);
    expect((await alert(2)).isOk()).toBe(true);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: OFFICE, subject: 'New tender: RCC road' });
    expect(mails[0]!.text).toContain('https://app.test/tenders/1');
    expect(mails[0]!.text).toContain('https://app.test/f/yes');
    expect(mails[0]!.headers!['List-Unsubscribe']).toMatch(/^<https:\/\/api\.test\/api\/v1\/u\//);
    expect(await rows()).toEqual([
      { channel_type: 'email', status: 'sent', attempts: 1, last_error: null },
    ]);
    expect(await scrape()).toContain('nivida_alerts_sent_total{channel="email",outcome="sent"} 1');
  });

  it('sends one alert for each version that changed, besides the one for the new tender', async () => {
    await alert();
    for (const version_no of [2, 2, 3]) {
      expect((await alert(1, { kind: 'amendment', reasons: [], version_no })).isOk()).toBe(true);
    }
    expect(mails.map(({ subject }) => subject)).toEqual([
      'New tender: RCC road',
      'Tender changed: RCC road',
      'Tender changed: RCC road',
    ]);
    expect(mails[1]!.text).toContain('What changed: change of version 2');
    expect(mails[2]!.text).toContain('What changed: change of version 3');
  });

  it('sends nothing about a version without a change, and refuses one without a number', async () => {
    expect((await alert(1, { kind: 'amendment', version_no: 1 })).isOk()).toBe(true);
    expect((await alert(1, { kind: 'amendment' }))._unsafeUnwrapErr().kind).toBe('permanent');
    expect(mails).toHaveLength(0);
  });

  it.each([
    ['is gone', undefined],
    ['is closed', { status: 'closed' }],
    ['has passed its closing date', { closingAt: new Date(Date.now() - 1000) }],
  ])('sends nothing when the tender %s', async (_name, change) => {
    tender = change && ({ ...tender, ...change } as TenderView);
    expect((await alert()).isOk()).toBe(true);
    expect(mails).toHaveLength(0);
  });

  it('sends nothing on a channel that was turned off while the alert waited', async () => {
    await db.query('UPDATE alert_channels SET enabled = false');
    expect((await alert()).isOk()).toBe(true);
    expect(mails).toHaveLength(0);
  });

  it('tries a temporary error again, and gives up after the fifth attempt', async () => {
    failWith = { responseCode: 451 };
    expect((await alert(1))._unsafeUnwrapErr().kind).toBe('retryable');
    expect(await rows()).toMatchObject([{ status: 'retrying', attempts: 1 }]);
    await alert(5);
    expect(await rows()).toMatchObject([{ status: 'dead', attempts: 2 }]);
    expect(await scrape()).toContain('nivida_alerts_dead_total{channel="email"} 1');

    failWith = undefined;
    expect((await alert(1)).isOk()).toBe(true);
    expect(await rows()).toMatchObject([{ status: 'sent', attempts: 3, last_error: null }]);
  });

  it('does not repeat a permanent error', async () => {
    failWith = { responseCode: 550 };
    expect((await alert())._unsafeUnwrapErr().kind).toBe('permanent');
    expect(await rows()).toMatchObject([{ status: 'dead', last_error: 'mail server said no' }]);
  });

  it('does not send again by itself when the process stopped while sending', async () => {
    await alert();
    await db.query(`UPDATE notifications SET status = 'sending'`);
    expect((await alert(2))._unsafeUnwrapErr().kind).toBe('permanent');
    expect(mails).toHaveLength(1);
    expect(await rows()).toMatchObject([{ status: 'dead' }]);
  });

  it('refuses a payload that is not valid', async () => {
    expect((await alert(1, { user_id: 'x' }))._unsafeUnwrapErr().kind).toBe('permanent');
  });
});

describe('daily digest', () => {
  const DAY_MS = 86_400_000;
  const run = async (attempt = 1) => {
    const { rows: jobs } = await db.query<{ payload: { correlation_id: string } }>(
      `SELECT payload FROM queue_jobs WHERE topic = 'digest.scheduled' ORDER BY id`,
    );
    return notifier.service.handleDigest({ payload: jobs.at(-1)!.payload, attempt });
  };
  /** As if the alerts had come in the day before. */
  const nextMorning = async () => {
    await db.query(`UPDATE notifications SET updated_at = now() - interval '1 day'`);
    return notifier.service.startDigests();
  };

  beforeEach(async () => {
    await db.query(`UPDATE alert_channels SET timing = 'daily'`);
    await db.query(
      `INSERT INTO tenders (source_id, external_id, fingerprint, title, organisation, status)
       VALUES (1, 'T2', repeat('b', 64), 'Bridge', 'PWD', 'open')`,
    );
    tender = { ...tender!, closingAt: new Date(Date.now() + 9 * DAY_MS) };
    others = [{ ...tender, id: 2, title: 'Bridge', closingAt: new Date(Date.now() + 5 * DAY_MS) }];
  });

  it('keeps the alerts and sends them together, once', async () => {
    await alert();
    await alert(2);
    await alert(1, { tender_id: 2, kind: 'amendment', reasons: [], version_no: 2 });
    await alert(1, { tender_id: 2, kind: 'amendment', reasons: [], version_no: 3 });
    expect(mails).toHaveLength(0);
    expect(await notifier.service.startDigests()).toBe(0); // they came after 8:00

    expect(await nextMorning()).toBe(1);
    expect(await notifier.service.startDigests()).toBe(0);
    expect((await run()).isOk()).toBe(true);
    expect((await run(2)).isOk()).toBe(true);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({
      to: OFFICE,
      subject: 'Your tenders today: 1 new, 1 changed',
    });
    expect(mails[0]!.text).toMatch(/1\. Bridge[^]*2\. RCC road/); // the one that closes first
    expect(mails[0]!.text).toContain('What changed: change of version 2; change of version 3');
    expect((await rows()).map(({ status }) => status)).toEqual(['sent', 'sent', 'sent']);
    const metrics = await scrape();
    expect(metrics).toContain('nivida_alerts_sent_total{channel="email",outcome="sent"} 1');
    expect(metrics).not.toContain('nivida_alert_delay_seconds_count{');
  });

  it('sends a tender at once that closes before the next digest', async () => {
    tender = { ...tender!, closingAt: new Date(Date.now() + 60_000) };
    await alert();
    expect(mails.map(({ subject }) => subject)).toEqual(['New tender: RCC road']);
  });

  it('leaves out what closed, and sends nothing when nothing is left', async () => {
    await alert();
    await alert(1, { tender_id: 2 });
    await nextMorning();
    tender = { ...tender!, status: 'closed' };
    await run();
    expect(mails[0]!.subject).toBe('Your tenders today: 1 new');
    expect(await rows()).toHaveLength(1);

    await db.query(`UPDATE notifications SET status = 'waiting'`);
    others = [];
    expect((await run()).isOk()).toBe(true);
    expect(mails).toHaveLength(1);
    expect(await rows()).toEqual([]);
  });

  it('sends nothing on a channel that was turned off or removed', async () => {
    await alert();
    await nextMorning();
    await db.query('UPDATE alert_channels SET enabled = false');
    expect((await run()).isOk()).toBe(true);
    expect(await rows()).toEqual([]);

    await db.query('UPDATE alert_channels SET enabled = true');
    await alert();
    await db.query('DELETE FROM alert_channels');
    expect(await nextMorning()).toBe(0);
    expect(await rows()).toEqual([]);
    expect(mails).toHaveLength(0);
  });

  it('tries a temporary error again and can be replayed after it gave up', async () => {
    await alert();
    await nextMorning();
    failWith = { responseCode: 451 };
    expect((await run())._unsafeUnwrapErr().kind).toBe('retryable');
    expect(await rows()).toMatchObject([{ status: 'retrying', attempts: 1 }]);
    await run(5);
    expect(await rows()).toMatchObject([{ status: 'dead', attempts: 2 }]);
    failWith = undefined;
    expect((await run()).isOk()).toBe(true);
    expect(await rows()).toMatchObject([{ status: 'sent', attempts: 3, last_error: null }]);
    expect(mails).toHaveLength(1);
  });

  it('does not send again by itself when the process stopped while sending', async () => {
    await alert();
    await nextMorning();
    await db.query(`UPDATE notifications SET status = 'sending'`);
    expect((await run(2))._unsafeUnwrapErr().kind).toBe('permanent');
    expect(await rows()).toMatchObject([{ status: 'dead' }]);
    expect(mails).toHaveLength(0);
  });

  it('takes over an alert that failed before the user chose the digest', async () => {
    await db.query(`UPDATE alert_channels SET timing = 'instant'`);
    failWith = { responseCode: 451 };
    await alert();
    failWith = undefined;
    await db.query(`UPDATE alert_channels SET timing = 'daily'`);
    expect((await alert(2)).isOk()).toBe(true);
    await nextMorning();
    await run();
    expect(mails.map(({ subject }) => subject)).toEqual(['Your tenders today: 1 new']);
  });

  it('refuses a payload that is not valid', async () => {
    const bad = { payload: { correlation_id: 'c', channel_id: 1, day: 'today' }, attempt: 1 };
    expect((await notifier.service.handleDigest(bad))._unsafeUnwrapErr().kind).toBe('permanent');
  });
});

describe('unsubscribe link', () => {
  const url = (value: string) => `/api/v1/u/${value}`;

  it('shows the masked address, then stops only this channel', async () => {
    const link = url(await token());
    const page = await request(app).get(link);
    expect(page.body).toEqual({
      channel: { type: 'email', address: 'o***@sharmabuilders.in' },
      already_unsubscribed: false,
    });
    for (let i = 0; i < 2; i += 1) {
      const stopped = await request(app).post(link).send({ scope: 'channel' });
      expect([stopped.status, stopped.body.message]).toEqual([
        200,
        "You won't get Nivida alerts on this email any more. You can turn them on again in Settings.",
      ]);
    }
    expect(await channel(1)).toEqual({ enabled: false, unsubscribed_via: 'link' });
    expect(await channel(2)).toMatchObject({ enabled: true });
    expect((await request(app).get(link)).body.already_unsubscribed).toBe(true);
    expect(await scrape()).toContain('nivida_unsubscribes_total{channel="email",via="link"} 1');
  });

  it('stops every channel with scope all', async () => {
    const result = await request(app)
      .post(url(await token()))
      .send({ scope: 'all' });
    expect(result.body.message).toBe(
      "You won't get Nivida alerts any more. You can turn them on again in Settings.",
    );
    expect(await channel(2)).toEqual({ enabled: false, unsubscribed_via: 'link' });
  });

  it('takes the one-click form of a mail client', async () => {
    await request(app)
      .post(url(await token()))
      .type('form')
      .send('List-Unsubscribe=One-Click')
      .expect(200);
    expect(await channel(1)).toEqual({ enabled: false, unsubscribed_via: 'list_header' });
  });

  it('refuses a changed link and a wrong scope', async () => {
    const good = await token();
    for (const method of ['get', 'post'] as const) {
      const bad = await request(app)[method](url(`${good}x`));
      expect([bad.status, bad.body.error.code]).toEqual([400, 'UNSUBSCRIBE_LINK_INVALID']);
    }
    await request(app).post(url(good)).send({ scope: 'x' }).expect(422);
  });
});

describe('admin', () => {
  const as = (role: 'user' | 'admin', method: 'get' | 'post', path: string) =>
    request(app)
      [method](`/api/v1${path}`)
      .set('Cookie', `nv_session=${signSessionToken({ id: 2, role }, SECRET)}`);

  beforeEach(() =>
    db.query(
      `INSERT INTO queue_jobs (topic, payload, status, attempts, last_error)
       VALUES ('match.found', '{}', 'dead', 5, 'smtp down'), ('tender.collected', '{}', 'dead', 1, 'bad'),
              ('match.found', '{}', 'pending', 0, NULL)`,
    ),
  );

  it('lists failed jobs, also of one topic', async () => {
    const all = await as('admin', 'get', '/admin/dlq').expect(200);
    expect((all.body.items as { id: number }[]).map(({ id }) => id)).toEqual([2, 1]);
    const one = await as('admin', 'get', '/admin/dlq?topic=match.found').expect(200);
    expect(one.body.items).toEqual([
      {
        id: 1,
        topic: 'match.found',
        attempts: 5,
        last_error: 'smtp down',
        failed_at: expect.stringMatching(/Z$/) as unknown,
      },
    ]);
  });

  it('puts a failed job back in the queue once', async () => {
    const replayed = await as('admin', 'post', '/admin/dlq/1/replay');
    expect([replayed.status, replayed.body]).toEqual([202, { id: 1, status: 'pending' }]);
    const again = await as('admin', 'post', '/admin/dlq/1/replay');
    expect([again.status, again.body.error.code]).toEqual([409, 'JOB_NOT_DEAD']);
    await as('admin', 'post', '/admin/dlq/99/replay').expect(404);
    await as('admin', 'post', '/admin/dlq/x/replay').expect(422);
    const { rows: jobs } = await db.query('SELECT attempts FROM queue_jobs WHERE id = 1');
    expect(jobs).toEqual([{ attempts: 0 }]);
  });

  it('gives the summary numbers', async () => {
    await alert();
    failWith = { responseCode: 550 };
    await db.query(
      `INSERT INTO tenders (source_id, external_id, fingerprint, title, organisation, status)
       VALUES (1, 'T2', repeat('b', 64), 'Bridge', 'PWD', 'open')`,
    );
    tender = { ...tender!, id: 2 };
    await alert(1, { tender_id: 2 });
    const { body } = await as('admin', 'get', '/admin/metrics').expect(200);
    expect(body).toEqual({
      users: 2,
      alerts_sent_24h: 1,
      alert_failure_rate_24h: 0.5,
      queue_pending: 1,
      dead_jobs: 2,
      sources_failing: [],
      ai_cost_today_rupees: null,
    });
  });

  it('is only for admins', async () => {
    await as('user', 'get', '/admin/dlq').expect(403);
    await as('user', 'post', '/admin/dlq/1/replay').expect(403);
    await as('user', 'get', '/admin/metrics').expect(403);
    await request(app).get('/api/v1/admin/metrics').expect(401);
  });
});

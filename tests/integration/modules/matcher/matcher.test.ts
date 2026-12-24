import { join } from 'node:path';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import request from 'supertest';

import { createApp } from '../../../../src/app';
import { createDb, pingDb } from '../../../../src/database/db';
import type { Db } from '../../../../src/database/db';
import { runMigrations } from '../../../../src/database/migrator';
import { createMatcherModule } from '../../../../src/modules/matcher';
import { createProcessorModule } from '../../../../src/modules/processor';
import { SiteLimiter } from '../../../../src/shared/http/site-limiter';
import { createMetrics } from '../../../../src/shared/metrics/metrics';
import { DbQueue } from '../../../../src/shared/queue/db-queue';
import { signSessionToken } from '../../../../src/shared/utils/session-token';
import { MemoryStore } from '../../../helpers/memory-store';
import { startPostgres } from '../../../helpers/postgres';
import { silenceLogger } from '../../../helpers/silence-logger';
import { waitFor } from '../../../helpers/wait-for';

silenceLogger();

const SECRET = 'integration-test-secret-at-least-32-chars';
const DAY = 86_400_000;
const PROFILE = {
  description: 'We are a Class A civil contractor in Dehradun doing road and bridge work.',
  states: ['UK', 'UP'],
  min_value: 1_000_000,
  max_value: 50_000_000,
  types: ['tender'],
};

let container: StartedPostgreSqlContainer;
let db: Db;
let queue: DbQueue;
let matcher: ReturnType<typeof createMatcherModule>;
let app: ReturnType<typeof createApp>;
let scrape: () => Promise<string>;

beforeAll(async () => {
  container = await startPostgres();
  db = createDb({ connectionString: container.getConnectionUri(), max: 10 });
  await runMigrations(db, join(__dirname, '../../../../src/database/migrations'));
}, 120_000);
afterAll(async () => {
  await db?.end();
  await container?.stop();
});

beforeEach(async () => {
  await db.query('TRUNCATE users, sources, tenders, queue_jobs RESTART IDENTITY CASCADE');
  await db.query(`INSERT INTO users (email) VALUES ('a@example.com'), ('b@example.com')`);
  await db.query(
    `INSERT INTO sources (name, type, base_url, schedule)
     VALUES ('uk', 'website', 'https://uktenders.gov.in', '0 * * * *')`,
  );
  const metrics = createMetrics({ version: 't', commit: 't' });
  queue = new DbQueue(db, metrics, { pollIntervalMs: 200, concurrency: 5 });
  const processor = createProcessorModule(db, {
    queue,
    registry: metrics.registry,
    store: new MemoryStore(),
    siteLimiter: new SiteLimiter(),
  });
  matcher = createMatcherModule(db, {
    queue,
    registry: metrics.registry,
    jwtSecret: SECRET,
    tenders: processor.service,
  });
  scrape = () => metrics.registry.metrics();
  app = createApp({
    env: { FRONTEND_ORIGIN: 'http://localhost:3000', JSON_BODY_LIMIT: '100kb', APP_VERSION: 't' },
    metrics,
    checkDb: () => pingDb(db),
    apiRouters: [matcher.router],
  });
  await queue.start();
});
afterEach(() => queue.stop());

type Options = { user?: number; body?: object };
function call(method: 'get' | 'put' | 'post' | 'delete', path: string, options: Options = {}) {
  const token = signSessionToken({ id: options.user ?? 1, role: 'user' }, SECRET);
  return request(app)
    [method](`/api/v1${path}`)
    .set('Cookie', `nv_session=${token}`)
    .send(options.body);
}

let next = 0;
async function addTender(over: Record<string, unknown> = {}): Promise<number> {
  const t = {
    title: 'Construction of RCC road, Vikasnagar',
    state: 'UK',
    value: 2_450_000,
    closing: new Date(Date.now() + 20 * DAY),
    status: 'open',
    category: 'Road work',
    ...over,
  };
  next += 1;
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO tenders (source_id, external_id, fingerprint, title, organisation, state, district,
                          value_inr, closing_at, status)
     VALUES (1, $1, repeat('a', 64), $2, 'PWD Uttarakhand', $3, 'Dehradun', $4, $5, $6) RETURNING id`,
    [`T${next}`, t.title, t.state, t.value, t.closing, t.status],
  );
  const id = Number(rows[0]!.id);
  await db.query(
    `INSERT INTO tender_ai (tender_id, summary, fields_json, schema_version, model)
     VALUES ($1, 'A road.', $2, 2, 'fake')`,
    [id, JSON.stringify({ work: { category: t.category, keywords: [t.category] } })],
  );
  await db.query(
    `INSERT INTO tender_sources (source_id, external_id, tender_id, url, first_seen_at, last_seen_at)
     VALUES (1, $1, $2, 'https://uktenders.gov.in/t', now(), now())`,
    [`T${next}`, id],
  );
  const version = await db.query<{ id: string }>(
    'INSERT INTO tender_versions (tender_id, version_no) VALUES ($1, 1) RETURNING id',
    [id],
  );
  await db.query(
    `INSERT INTO tender_documents (version_id, url, protection_status)
     VALUES ($1, 'https://uktenders.gov.in/NIT.pdf', 'protected')`,
    [version.rows[0]!.id],
  );
  return id;
}
const announce = (id: number) =>
  queue.publish('tender.created', { correlation_id: 'c', tender_id: id, version_no: 1 });
const idle = () =>
  waitFor(async () => {
    const { rows } = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM queue_jobs
       WHERE status IN ('pending', 'running') AND consumer_group IS NOT NULL`,
    );
    return rows[0]!.n === '0';
  });
const saveProfile = async (user = 1, over = {}) => {
  await call('put', '/me/business_profile', { user, body: { ...PROFILE, ...over } }).expect(200);
  await idle();
};
const feed = async (query = '', user = 1) =>
  (await call('get', `/recommendations${query}`, { user }).expect(200)).body as {
    items: Record<string, unknown>[];
    next_cursor: string | null;
  };
const ids = (page: { items: Record<string, unknown>[] }) => page.items.map((i) => i.tender_id);
const matchJobs = async () =>
  (
    await db.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM queue_jobs WHERE topic = 'match.found' ORDER BY id`,
    )
  ).rows.map(({ payload }) => payload);

describe('business profile', () => {
  it('is 404 before it is saved, then comes back as saved', async () => {
    expect((await call('get', '/me/business_profile')).status).toBe(404);
    const saved = await call('put', '/me/business_profile', { body: PROFILE }).expect(200);
    expect(saved.body).toEqual({ ...PROFILE, updated_at: expect.any(String) });
    expect((await call('get', '/me/business_profile')).body).toEqual(saved.body);
    // Optional fields that are left out are cleared.
    const { description, states } = PROFILE;
    const second = await call('put', '/me/business_profile', { body: { description, states } });
    expect(second.body).toMatchObject({ min_value: null, max_value: null, types: ['tender'] });
  });

  it('checks every field', async () => {
    const res = await call('put', '/me/business_profile', {
      body: { description: 'short', states: [], types: ['x'] },
    });
    expect(res.status).toBe(422);
    expect((res.body.error.details as { field: string }[]).map((d) => d.field)).toEqual([
      'description',
      'states',
      'types.0',
    ]);
    const range = await call('put', '/me/business_profile', {
      body: { ...PROFILE, min_value: 2, max_value: 1 },
    });
    expect(range.body.error.details).toEqual([
      { field: 'min_value', message: "Minimum value can't be more than maximum value." },
    ]);
  });

  it('needs a session', async () => {
    for (const path of ['/me/business_profile', '/recommendations', '/tenders/1']) {
      await request(app).get(`/api/v1${path}`).expect(401);
    }
  });
});

describe('matching and the feed', () => {
  it('ranks the tenders that are open when the profile is saved, without alerts', async () => {
    const road = await addTender();
    await addTender({ title: 'Supply of laptops', category: 'IT hardware' });
    await addTender({ state: 'GA' });
    await addTender({ status: 'closed' });
    await addTender({ status: 'received' });
    await saveProfile();
    const page = await feed();
    expect(page).toEqual({
      items: [
        {
          tender_id: road,
          title: 'Construction of RCC road, Vikasnagar',
          department: 'PWD Uttarakhand',
          state: 'UK',
          value: 2450000,
          closing_at: expect.stringMatching(/Z$/),
          status: 'open',
          score: expect.any(Number),
          reasons: ['road work', 'Dehradun district', 'value in your range'],
          documents_locked: true,
          saved: false,
          feedback: null,
        },
      ],
      next_cursor: null,
    });
    expect(await matchJobs()).toEqual([]);
  });

  it('a new tender becomes one match.found per fitting user, also when the job runs twice', async () => {
    await saveProfile(1);
    await saveProfile(2, {
      description: 'We sell laptops, printers and computers to schools here.',
    });
    const id = await addTender();
    await announce(id);
    await announce(id);
    await idle();
    expect(await matchJobs()).toEqual([
      expect.objectContaining({ user_id: 1, tender_id: id, kind: 'new', correlation_id: 'c' }),
    ]);
    expect(ids(await feed('', 1))).toEqual([id]);
    expect(ids(await feed('', 2))).toEqual([]);
    expect(await scrape()).toContain('nivida_matches_total 1');
  });

  it('tells a change to users who matched or saved the tender, and to nobody else', async () => {
    const id = await addTender();
    const laptops = { description: 'We sell laptops, printers and computers to schools here.' };
    await db.query(
      `INSERT INTO users (email) VALUES ('c@example.com'), ('d@example.com'), ('e@example.com')`,
    );
    await saveProfile(1); // matched
    await call('put', `/tenders/${id}/save`, { user: 2 }).expect(204); // saved, has no profile
    await saveProfile(3); // matched, but not relevant
    await call('post', '/feedback', {
      user: 3,
      body: { tender_id: id, relevant: false },
    }).expect(201);
    await saveProfile(4, laptops); // never saw it
    await idle();
    await db.query(
      `INSERT INTO tender_versions (tender_id, version_no, changes_json)
       VALUES ($1, 2, '[{"field":"title","text":"title changed"}]')`,
      [id],
    );
    await saveProfile(5); // matched only after the change
    const change = { correlation_id: 'c', tender_id: id, version_no: 2 };
    await queue.publish('tender.amended', change);
    await idle();
    expect(await matchJobs()).toEqual(
      [1, 2].map((user_id) => ({ ...change, user_id, reasons: [], kind: 'amendment' })),
    );
  });

  it('tells a user whose match ends with the change, and alerts a new match as new', async () => {
    const id = await addTender({ state: 'GA' });
    await saveProfile(1, { states: ['GA'] });
    await saveProfile(2);
    await db.query(`UPDATE tenders SET state = 'UK'`);
    await db.query(
      `INSERT INTO tender_versions (tender_id, version_no, changes_json)
       VALUES ($1, 2, '[{"field":"title","text":"title changed"}]')`,
      [id],
    );
    await queue.publish('tender.amended', { correlation_id: 'c', tender_id: id, version_no: 2 });
    await idle();
    expect(await matchJobs()).toEqual([
      expect.objectContaining({ user_id: 1, kind: 'amendment', version_no: 2 }),
      expect.objectContaining({ user_id: 2, kind: 'new' }),
    ]);
    expect(ids(await feed('', 1))).toEqual([]);
  });

  it('pages through the feed without repeats and filters it', async () => {
    const all: number[] = [];
    for (let i = 0; i < 5; i += 1) all.push(await addTender({ value: 2_000_000 + i }));
    const soon = await addTender({ closing: new Date(Date.now() + 2 * DAY), state: 'UP' });
    await saveProfile();
    const seen: unknown[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page = await feed(`?limit=2${cursor && `&cursor=${cursor}`}`);
      seen.push(...ids(page));
      cursor = page.next_cursor;
    }
    expect([...seen].sort()).toEqual([...all, soon].sort());
    expect(ids(await feed('?state=UP'))).toEqual([soon]);
    expect(ids(await feed('?closing_within_days=5'))).toEqual([soon]);
    expect(ids(await feed('?min_value=2000004&max_value=2000004'))).toEqual([all[4]]);
    expect((await call('get', '/recommendations?limit=51')).body.error.details).toEqual([
      { field: 'limit', message: 'limit must be between 1 and 50.' },
    ]);
  });
});

describe('tender page, saving and feedback', () => {
  it('shows a tender with what the user did with it', async () => {
    const id = await addTender();
    await call('put', `/tenders/${id}/save`).expect(204);
    await call('put', `/tenders/${id}/save`).expect(204);
    const res = await call('get', `/tenders/${id}`).expect(200);
    expect(res.body).toMatchObject({
      id,
      summary: 'A road.',
      saved: true,
      feedback: null,
      documents: [
        { name: 'NIT.pdf', url: 'https://uktenders.gov.in/NIT.pdf', protection: 'protected' },
      ],
      sources: [{ portal: 'uktenders.gov.in', url: 'https://uktenders.gov.in/t' }],
      amendments: [],
      notable_points: [],
    });
    expect((await call('get', `/tenders/${id}`, { user: 2 })).body.saved).toBe(false);
    await call('delete', `/tenders/${id}/save`).expect(204);
    expect((await call('get', `/tenders/${id}`)).body.saved).toBe(false);
  });

  it('answers 404 for a tender that is unknown or not ready', async () => {
    const hidden = await addTender({ status: 'received' });
    for (const id of [hidden, 999]) {
      const res = await call('get', `/tenders/${id}`);
      expect([res.status, res.body.error.code]).toEqual([404, 'TENDER_NOT_FOUND']);
      await call('put', `/tenders/${id}/save`).expect(404);
      await call('post', '/feedback', { body: { tender_id: id, relevant: true } }).expect(404);
    }
    await call('get', '/tenders/abc').expect(422);
  });

  it('lists saved tenders by closing date, closed ones last', async () => {
    const closed = await addTender({ status: 'closed', closing: new Date(Date.now() - DAY) });
    const late = await addTender({ closing: new Date(Date.now() + 9 * DAY) });
    const soon = await addTender({ closing: new Date(Date.now() + 3 * DAY), state: 'GA' });
    await addTender();
    for (const id of [closed, late, soon]) await call('put', `/tenders/${id}/save`).expect(204);
    const first = await feed('?saved=true&limit=2');
    expect(ids(first)).toEqual([soon, late]);
    expect(ids(await feed(`?saved=true&limit=2&cursor=${first.next_cursor}`))).toEqual([closed]);
    expect(first.items.every((item) => item.saved)).toBe(true);
  });

  it('keeps the latest answer, hides not relevant ones, and reset brings them back', async () => {
    const id = await addTender();
    await saveProfile();
    const answer = (body: object) =>
      call('post', '/feedback', { body: { tender_id: id, ...body } });
    const first = await answer({ relevant: false, reason: 'wrong_area' }).expect(201);
    expect(first.body).toEqual({
      tender_id: id,
      relevant: false,
      recorded_at: expect.any(String),
    });
    expect(ids(await feed())).toEqual([]);
    expect((await call('get', `/tenders/${id}`)).body.feedback).toEqual({
      relevant: false,
      reason: 'wrong_area',
    });
    await answer({ relevant: true, reason: 'other' }).expect(201);
    expect((await feed()).items[0]!.feedback).toEqual({ relevant: true, reason: null });
    await answer({ relevant: 'yes' }).expect(422);

    await answer({ relevant: false }).expect(201);
    await call('put', `/tenders/${id}/save`).expect(204);
    await call('post', '/me/feedback/reset').expect(204);
    await idle();
    expect((await feed()).items[0]).toMatchObject({ tender_id: id, feedback: null, saved: true });
  });

  it('five "not relevant" answers lower similar tenders', async () => {
    const bridge = await addTender({ title: 'New bridge', category: 'Bridge' });
    const roads: number[] = [];
    for (let i = 0; i < 6; i += 1) roads.push(await addTender());
    await saveProfile();
    const scoreOf = async (id: number) =>
      (await feed()).items.find((item) => item.tender_id === id)?.score as number | undefined;
    const before = await scoreOf(roads[5]!);
    const bridgeBefore = await scoreOf(bridge);
    for (const id of roads.slice(0, 5)) {
      await call('post', '/feedback', { body: { tender_id: id, relevant: false } }).expect(201);
    }
    await idle();
    expect((await scoreOf(roads[5]!)) ?? 0).toBeLessThan(before!);
    expect(await scoreOf(bridge)).toBeCloseTo(bridgeBefore!, 2);
  });
});

describe('one-tap feedback link', () => {
  it('shows the tender, then records the answer without a session', async () => {
    const id = await addTender();
    const token = matcher.service.feedbackToken({
      userId: 1,
      tenderId: id,
      relevant: false,
      channel: 'email',
    });
    const link = `/api/v1/f/${token}`;
    const shown = await request(app).get(link).expect(200);
    expect(shown.body).toEqual({
      tender_id: id,
      title: 'Construction of RCC road, Vikasnagar',
      relevant: false,
    });
    expect((await call('get', `/tenders/${id}`)).body.feedback).toBeNull();
    await request(app).post(link).expect(200);
    const again = await request(app).post(link).send({ reason: 'too_small' }).expect(200);
    expect(again.body).toEqual({
      message: 'Thanks, you will see fewer tenders like this.',
      tender_id: id,
    });
    expect((await call('get', `/tenders/${id}`)).body.feedback).toEqual({
      relevant: false,
      reason: 'too_small',
    });
    expect(await scrape()).toContain('nivida_feedback_total{relevant="false",via="link"} 2');
    expect(await scrape()).toContain('nivida_feedback_relevant_ratio 0');
  });

  it('refuses a broken link', async () => {
    for (const method of ['get', 'post'] as const) {
      const res = await request(app)[method]('/api/v1/f/abc.def');
      expect([res.status, res.body.error.code]).toEqual([410, 'FEEDBACK_LINK_INVALID']);
    }
  });
});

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
import { signSessionToken } from '../../../../src/shared/utils/session-token';
import { FakeQueue } from '../../../helpers/fake-queue';
import { MemoryStore } from '../../../helpers/memory-store';
import { startPostgres } from '../../../helpers/postgres';
import { silenceLogger } from '../../../helpers/silence-logger';

silenceLogger();

const SECRET = 'integration-test-secret-at-least-32-chars';
let container: StartedPostgreSqlContainer;
let db: Db;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  container = await startPostgres();
  db = createDb({ connectionString: container.getConnectionUri(), max: 5 });
  await runMigrations(db, join(__dirname, '../../../../src/database/migrations'));
}, 120_000);

afterAll(async () => {
  await db?.end();
  await container?.stop();
});

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);

async function addTender(tender: {
  title: string;
  state?: string | null;
  value?: number | null;
  closing?: Date | null;
  status?: string;
}) {
  const { rows } = await db.query<{ id: string }>(
    `WITH t AS (
       INSERT INTO tenders (source_id, external_id, fingerprint, title, organisation, state,
                            value_inr, closing_at, status)
       VALUES (1, gen_random_uuid()::text, repeat('a', 64), $1, 'PWD', $2, $3, $4, $5)
       RETURNING id, external_id
     ), v AS (
       INSERT INTO tender_versions (tender_id, version_no) SELECT id, 1 FROM t RETURNING id
     ), d AS (
       INSERT INTO tender_documents (version_id, url, protection_status)
       SELECT id, 'https://uktenders.gov.in/files/NIT%2047.pdf', 'readable' FROM v
     ), s AS (
       INSERT INTO tender_sources (source_id, external_id, tender_id, url, first_seen_at, last_seen_at)
       SELECT 1, external_id, id, 'https://uktenders.gov.in/t', now(), now() FROM t
     )
     SELECT id FROM t`,
    [
      tender.title,
      tender.state === undefined ? 'UK' : tender.state,
      tender.value === undefined ? 2_450_000 : tender.value,
      tender.closing === undefined ? inDays(20) : tender.closing,
      tender.status ?? 'open',
    ],
  );
  return Number(rows[0]!.id);
}

beforeEach(async () => {
  await db.query('TRUNCATE sources, tenders, users RESTART IDENTITY CASCADE');
  await db.query(
    `INSERT INTO sources (name, type, base_url, schedule)
     VALUES ('uktenders', 'website', 'https://uktenders.gov.in', '*/10 * * * *')`,
  );
  await db.query("INSERT INTO users (email) VALUES ('a@example.com'), ('b@example.com')");
  const metrics = createMetrics({ version: 't', commit: 't' });
  const processor = createProcessorModule(db, {
    queue: new FakeQueue(),
    jwtSecret: SECRET,
    registry: metrics.registry,
    store: new MemoryStore(),
    siteLimiter: new SiteLimiter(),
  });
  const matcher = createMatcherModule(db, {
    jwtSecret: SECRET,
    registry: metrics.registry,
    tenders: processor.service,
  });
  app = createApp({
    env: { FRONTEND_ORIGIN: 'http://localhost:3000', JSON_BODY_LIMIT: '100kb', APP_VERSION: 't' },
    metrics,
    checkDb: () => pingDb(db),
    apiRouters: [processor.router, matcher.router],
  });
});

type Method = 'get' | 'put' | 'post' | 'delete';
const call = (method: Method, path: string, body?: object, user = 1) =>
  request(app)
    [method](`/api/v1${path}`)
    .set('Cookie', `nv_session=${signSessionToken({ id: user, role: 'user' }, SECRET)}`)
    .send(body);

const profile = {
  description: 'We are a Class A civil contractor in Dehradun doing road and building work.',
  states: ['UK', 'UP'],
  min_value: 1_000_000,
  max_value: 50_000_000,
  types: ['tender'],
};
const feed = async (query = '') => {
  const res = await call('get', `/recommendations${query}`);
  expect(res.status).toBe(200);
  return res.body as {
    items: { tender_id: number; title: string; score: number; reasons: string[]; saved: boolean }[];
    next_cursor: string | null;
  };
};
const titles = async (query?: string) => (await feed(query)).items.map((item) => item.title);

describe('business profile', () => {
  it('is 404 until it is saved, and each user has their own', async () => {
    expect((await call('get', '/me/business_profile')).status).toBe(404);
    expect((await feed()).items).toEqual([]);

    const saved = await call('put', '/me/business_profile', profile);
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ ...profile, updated_at: expect.any(String) as string });
    await call('put', '/me/business_profile', { ...profile, states: ['UK'], min_value: undefined });
    expect((await call('get', '/me/business_profile')).body).toMatchObject({
      states: ['UK'],
      min_value: null,
    });
    expect((await call('get', '/me/business_profile', undefined, 2)).status).toBe(404);
  });

  it('answers 422 with the messages of the contract', async () => {
    const short = await call('put', '/me/business_profile', { ...profile, description: 'Roads' });
    expect(short.body.error.details).toEqual([
      { field: 'description', message: 'Write at least 50 characters about your business.' },
    ]);
    const range = await call('put', '/me/business_profile', { ...profile, min_value: 6e7 });
    expect(range.body.error.details[0].message).toBe(
      "Minimum value can't be more than maximum value.",
    );
    expect((await request(app).get('/api/v1/recommendations')).status).toBe(401);
  });
});

describe('recommendations', () => {
  beforeEach(() => call('put', '/me/business_profile', profile));

  it('returns fitting tenders, best first, and applies the hard filters', async () => {
    await addTender({ title: 'Supply of medicines to the hospital store' });
    await addTender({ title: 'Repair of school building', value: null });
    await addTender({ title: 'Road and building work in Dehradun' });
    await addTender({ title: 'Road in Bihar', state: 'BR' });
    await addTender({ title: 'Road too big', value: 90_000_000 });
    await addTender({ title: 'Road that is over', closing: inDays(-1) });
    await addTender({ title: 'Road still in the pipeline', status: 'received' });
    await addTender({ title: 'Catering for the canteen' });

    const { items } = await feed();
    expect(items[0]).toMatchObject({
      title: 'Road and building work in Dehradun',
      reasons: ['road work', 'building work', 'in your state', 'value in your range'],
      saved: false,
    });
    expect(items.map((item) => item.title)).toContain('Repair of school building');
    for (const title of [
      'Supply of medicines to the hospital store',
      'Road in Bihar',
      'Road too big',
      'Road that is over',
      'Catering for the canteen',
    ]) {
      expect(items.map((item) => item.title)).not.toContain(title);
    }
    expect(items).not.toContainEqual(
      expect.objectContaining({ title: 'Road still in the pipeline' }),
    );
  });

  it('filters and pages without repeating a tender', async () => {
    for (let i = 1; i <= 5; i += 1) await addTender({ title: `Road ${i}` });
    await addTender({ title: 'Road soon', closing: inDays(3), state: 'UP', value: 4_000_000 });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await feed(`?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...page.items.map((item) => item.title));
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);

    expect(await titles('?closing_within_days=5')).toEqual(['Road soon']);
    expect(await titles('?state=UP')).toEqual(['Road soon']);
    expect(await titles('?state=BR')).toEqual([]);
    expect(await titles('?min_value=3000000')).toEqual(['Road soon']);
    expect((await call('get', '/recommendations?limit=51')).body.error.details[0].message).toBe(
      'limit must be between 1 and 50.',
    );
    expect((await call('get', '/recommendations?cursor=x')).status).toBe(422);
  });

  it('saves and unsaves; both can be repeated', async () => {
    const id = await addTender({ title: 'Road' });
    for (const [method, saved] of [
      ['put', true],
      ['put', true],
      ['delete', false],
      ['delete', false],
    ] as const) {
      expect((await call(method, `/tenders/${id}/save`)).status).toBe(204);
      expect((await feed()).items[0]!.saved).toBe(saved);
    }
    expect((await call('put', '/tenders/999/save')).body.error.code).toBe('TENDER_NOT_FOUND');
  });

  it('learns from feedback, hides what is not relevant, and forgets on reset', async () => {
    const road = await addTender({ title: 'Road repair' });
    const building = await addTender({ title: 'Building repair' });
    await call('put', `/tenders/${road}/save`);
    const answer = (tender_id: number, relevant: boolean, reason?: string) =>
      call('post', '/feedback', { tender_id, relevant, reason });

    const res = await answer(building, true);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      tender_id: building,
      relevant: true,
      recorded_at: expect.any(String) as string,
    });
    expect((await feed()).items[0]!.reasons).toContain('similar to tenders you liked');

    await answer(building, false, 'wrong_work'); // the latest answer wins
    expect(await titles()).toEqual(['Road repair']);

    expect((await call('post', '/me/feedback/reset')).status).toBe(204);
    const { items } = await feed();
    expect(items).toHaveLength(2);
    expect(items.find((item) => item.tender_id === road)!.saved).toBe(true);
    expect((await answer(999, true)).status).toBe(404);
    expect(
      (await call('post', '/feedback', { tender_id: road })).body.error.details[0].message,
    ).toBe('relevant must be true or false.');
  });
});

describe('GET /tenders/{id}', () => {
  it('shows the listing without AI fields', async () => {
    const id = await addTender({ title: 'Road', closing: new Date('2099-01-06T11:00:00Z') });
    const res = await call('get', `/tenders/${id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id,
      department: 'PWD',
      value: 2_450_000,
      nit_number: null,
      closing_at: '2099-01-06T11:00:00Z',
      status: 'open',
      summary: null,
      eligibility: [],
      notable_points: [],
      documents: [{ name: 'NIT 47.pdf', protection: 'readable' }],
      sources: [{ portal: 'uktenders', url: 'https://uktenders.gov.in/t' }],
      amendments: [],
    });
  });

  it('shows the AI fields and which of them are not sure', async () => {
    const id = await addTender({ title: 'Road' });
    const fields = {
      identity: { nit_number: '47/2026-27' },
      work: { completion_period_days: 180 },
      money: { tender_fee_inr: 1000 },
      dates: { bid_opening: '2099-01-07T06:00:00Z' },
      eligibility: {
        registration_class: 'Class C or above',
        min_turnover_inr: 1_000_000,
        turnover_years: 3,
        required_certificates: ['GST'],
      },
      notable_points: [
        { title: 'Site visit', detail: 'Is mandatory.', page: 4, source_quote: 'x' },
      ],
      confidence: { 'work.completion_period_days': 0.5, 'identity.nit_number': 0.9 },
    };
    await db.query(
      `INSERT INTO tender_ai (tender_id, summary, fields_json, schema_version, model)
       VALUES ($1, 'A road.', $2, 2, 'fake')`,
      [id, JSON.stringify(fields)],
    );
    expect((await call('get', `/tenders/${id}`)).body).toMatchObject({
      nit_number: '47/2026-27',
      completion_period_days: 180,
      tender_fee: 1000,
      bid_opening_at: '2099-01-07T06:00:00Z',
      summary: 'A road.',
      eligibility: ['Class C or above', 'Turnover of at least Rs 10,00,000 over 3 years', 'GST'],
      notable_points: [{ title: 'Site visit', detail: 'Is mandatory.', page: 4 }],
      low_confidence_fields: ['completion_period_days'],
    });
  });

  it('hides a tender that is not published', async () => {
    const id = await addTender({ title: 'Road', status: 'received' });
    expect((await call('get', `/tenders/${id}`)).body.error.code).toBe('TENDER_NOT_FOUND');
    expect((await call('get', '/tenders/x')).status).toBe(422);
    expect((await request(app).get(`/api/v1/tenders/${id}`)).status).toBe(401);
  });
});

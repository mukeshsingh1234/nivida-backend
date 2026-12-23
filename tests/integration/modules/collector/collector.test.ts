import { join } from 'node:path';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import request from 'supertest';

import { createApp } from '../../../../src/app';
import { createDb, pingDb } from '../../../../src/database/db';
import type { Db } from '../../../../src/database/db';
import { runMigrations } from '../../../../src/database/migrator';
import { createCollectorModule } from '../../../../src/modules/collector';
import { createMetrics } from '../../../../src/shared/metrics/metrics';
import { signSessionToken } from '../../../../src/shared/utils/session-token';
import { FakeQueue } from '../../../helpers/fake-queue';
import { startPostgres } from '../../../helpers/postgres';
import { silenceLogger } from '../../../helpers/silence-logger';

silenceLogger();

const SECRET = 'integration-test-secret-at-least-32-chars';
const NOW = new Date('2026-12-22T10:03:00Z');

let container: StartedPostgreSqlContainer;
let db: Db;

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
  await db.query('TRUNCATE sources, collection_runs, source_row_hashes RESTART IDENTITY CASCADE');
});

function makeApp() {
  const metrics = createMetrics({ version: 't', commit: 't' });
  const collector = createCollectorModule(db, {
    jwtSecret: SECRET,
    now: () => NOW,
    queue: new FakeQueue(),
    registry: metrics.registry,
    plugins: [],
  });
  return createApp({
    env: { FRONTEND_ORIGIN: 'http://localhost:3000', JSON_BODY_LIMIT: '100kb', APP_VERSION: 't' },
    metrics,
    checkDb: () => pingDb(db),
    apiRouters: [collector.router],
  });
}

const api = (path: string) => `/api/v1${path}`;
const cookie = (role: 'admin' | 'user') =>
  `nv_session=${signSessionToken({ id: 1, role }, SECRET)}`;
const ADMIN = cookie('admin');

const uktenders = {
  name: 'uktenders',
  type: 'website',
  base_url: 'https://uktenders.gov.in',
  schedule: '0 */2 * * *',
  settings: { list_selector: '#activeTenders tr', pages: 3 },
};

async function addRun(
  sourceId: number,
  startedAt: string,
  fields: { status?: string; detail?: string | null; found?: number; new?: number } = {},
) {
  await db.query(
    `INSERT INTO collection_runs
       (source_id, started_at, finished_at, status, detail, found_count, new_count)
     VALUES ($1, $2, $2::timestamptz + interval '4 seconds', $3, $4, $5, $6)`,
    [
      sourceId,
      startedAt,
      fields.status ?? 'ok',
      fields.detail === undefined ? 'ok' : fields.detail,
      fields.found ?? 41,
      fields.new ?? 6,
    ],
  );
}

describe('admin sources', () => {
  it('POST creates an active source, GET lists it', async () => {
    const app = makeApp();
    const created = await request(app)
      .post(api('/admin/sources'))
      .set('Cookie', ADMIN)
      .send(uktenders)
      .expect(201);
    const expected = {
      id: 1,
      ...uktenders,
      status: 'active',
      next_run_at: '2026-12-22T12:00:00Z',
      last_success_at: null,
      last_run: null,
    };
    expect(created.body).toEqual(expected);

    const list = await request(app).get(api('/admin/sources')).set('Cookie', ADMIN).expect(200);
    expect(list.body).toEqual({ items: [expected] });
  });

  it('GET shows the newest run and the last good run', async () => {
    const app = makeApp();
    await request(app).post(api('/admin/sources')).set('Cookie', ADMIN).send(uktenders);
    await addRun(1, '2026-12-22T06:00:00Z');
    await addRun(1, '2026-12-22T08:00:00Z', {
      status: 'blocked',
      detail: 'captcha',
      found: 0,
      new: 0,
    });

    const list = await request(app).get(api('/admin/sources')).set('Cookie', ADMIN).expect(200);
    expect(list.body.items[0]).toMatchObject({
      last_success_at: '2026-12-22T06:00:04Z',
      last_run: { status: 'blocked', found: 0, new: 0 },
    });
  });

  it('PATCH pauses and resumes a source', async () => {
    const app = makeApp();
    await request(app).post(api('/admin/sources')).set('Cookie', ADMIN).send(uktenders);

    const paused = await request(app)
      .patch(api('/admin/sources/1'))
      .set('Cookie', ADMIN)
      .send({ status: 'paused' })
      .expect(200);
    expect(paused.body).toMatchObject({ status: 'paused', next_run_at: null });

    const resumed = await request(app)
      .patch(api('/admin/sources/1'))
      .set('Cookie', ADMIN)
      .send({ status: 'active' })
      .expect(200);
    expect(resumed.body).toMatchObject({ status: 'active', next_run_at: '2026-12-22T12:00:00Z' });

    const { rows } = await db.query<{ active: boolean }>('SELECT active FROM sources');
    expect(rows[0]?.active).toBe(true);
  });

  it('answers 409 SOURCE_NAME_TAKEN for a duplicate name', async () => {
    const app = makeApp();
    await request(app).post(api('/admin/sources')).set('Cookie', ADMIN).send(uktenders);
    const res = await request(app).post(api('/admin/sources')).set('Cookie', ADMIN).send(uktenders);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'SOURCE_NAME_TAKEN',
      message: 'A source with this name already exists.',
    });
  });

  it('answers 422 for a bad cron expression', async () => {
    const app = makeApp();
    const res = await request(app)
      .post(api('/admin/sources'))
      .set('Cookie', ADMIN)
      .send({ ...uktenders, schedule: '99 * * * *' });
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([
      { field: 'schedule', message: 'schedule must be a valid cron expression.' },
    ]);
  });

  it('answers 404 NOT_FOUND for an unknown source', async () => {
    const app = makeApp();
    const res = await request(app)
      .patch(api('/admin/sources/99'))
      .set('Cookie', ADMIN)
      .send({ status: 'paused' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it.each([
    ['GET', '/admin/sources'],
    ['POST', '/admin/sources'],
    ['PATCH', '/admin/sources/1'],
    ['GET', '/admin/sources/1/runs'],
  ])('%s %s: 403 for a normal user, 401 without a session', async (method, path) => {
    const app = makeApp();
    const call = () => request(app)[method.toLowerCase() as 'get' | 'post' | 'patch'](api(path));
    const forbidden = await call().set('Cookie', cookie('user'));
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');
    expect((await call()).status).toBe(401);
  });
});

describe('GET /admin/sources/{id}/runs', () => {
  it('pages runs newest first with next_cursor', async () => {
    const app = makeApp();
    await request(app).post(api('/admin/sources')).set('Cookie', ADMIN).send(uktenders);
    for (const hour of ['00', '02', '04']) await addRun(1, `2026-12-22T${hour}:00:00Z`);

    const first = await request(app)
      .get(api('/admin/sources/1/runs?limit=2'))
      .set('Cookie', ADMIN)
      .expect(200);
    expect(first.body.items).toEqual([
      {
        id: 3,
        started_at: '2026-12-22T04:00:00Z',
        finished_at: '2026-12-22T04:00:04Z',
        status: 'ok',
        detail: 'ok',
        found: 41,
        new: 6,
        error: null,
      },
      expect.objectContaining({ id: 2 }),
    ]);
    expect(typeof first.body.next_cursor).toBe('string');

    const second = await request(app)
      .get(api('/admin/sources/1/runs'))
      .query({ limit: 2, cursor: first.body.next_cursor as string })
      .set('Cookie', ADMIN)
      .expect(200);
    const ids = (second.body.items as { id: number }[]).map((r) => r.id);
    expect(ids).toEqual([1]);
    expect(second.body.next_cursor).toBeNull();
  });

  it('answers 404 for an unknown source and 422 for a bad limit or cursor', async () => {
    const app = makeApp();
    await request(app).get(api('/admin/sources/99/runs')).set('Cookie', ADMIN).expect(404);
    await request(app).post(api('/admin/sources')).set('Cookie', ADMIN).send(uktenders);
    await request(app).get(api('/admin/sources/1/runs?limit=51')).set('Cookie', ADMIN).expect(422);
    await request(app)
      .get(api('/admin/sources/1/runs?cursor=bad'))
      .set('Cookie', ADMIN)
      .expect(422);
  });
});

describe('collector tables', () => {
  it('reject settings that are not a JSON object', async () => {
    await expect(
      db.query(
        `INSERT INTO sources (name, type, base_url, config_json, schedule)
         VALUES ('x', 'website', 'https://x.in', '[]', '* * * * *')`,
      ),
    ).rejects.toThrow(/check constraint/);
  });
});

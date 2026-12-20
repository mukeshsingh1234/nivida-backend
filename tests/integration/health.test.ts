import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import request from 'supertest';

import { createApp } from '../../src/app';
import { createDb, pingDb } from '../../src/database/db';
import type { Db } from '../../src/database/db';
import { createMetrics } from '../../src/shared/metrics/metrics';
import { silenceLogger } from '../helpers/silence-logger';
import { startPostgres } from '../helpers/postgres';

silenceLogger();

let container: StartedPostgreSqlContainer;
let db: Db;

beforeAll(async () => {
  container = await startPostgres();
  db = createDb({
    connectionString: container.getConnectionUri(),
    max: 2,
    connectionTimeoutMillis: 1000,
  });
}, 120_000);

afterAll(async () => {
  await db?.end();
  await container?.stop();
});

function app() {
  return createApp({
    env: {
      FRONTEND_ORIGIN: 'http://localhost:3000',
      JSON_BODY_LIMIT: '100kb',
      APP_VERSION: '1.4.0',
    },
    metrics: createMetrics({ version: '1.4.0', commit: 'test' }),
    checkDb: () => pingDb(db, 1500),
  });
}

describe('GET /health on a real database', () => {
  it('answers 200 while PostgreSQL is up', async () => {
    const res = await request(app()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', db: 'ok', version: '1.4.0' });
  });

  it('answers 503 once PostgreSQL is down', async () => {
    await container.stop();
    const res = await request(app()).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'down', db: 'error' });
  }, 30_000);
});

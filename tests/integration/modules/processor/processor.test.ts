import { join } from 'node:path';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

import { createDb, withTransaction } from '../../../../src/database/db';
import type { Db } from '../../../../src/database/db';
import { runMigrations } from '../../../../src/database/migrator';
import { createProcessorModule } from '../../../../src/modules/processor';
import type { TenderEvent, TenderStatus } from '../../../../src/modules/processor/tender-status';
import { createMetrics } from '../../../../src/shared/metrics/metrics';
import { DbQueue } from '../../../../src/shared/queue/db-queue';
import { startPostgres } from '../../../helpers/postgres';
import { silenceLogger } from '../../../helpers/silence-logger';
import { waitFor } from '../../../helpers/wait-for';

silenceLogger();

let container: StartedPostgreSqlContainer;
let db: Db;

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
  await db.query('TRUNCATE sources, tenders, queue_jobs RESTART IDENTITY CASCADE');
  await db.query(
    `INSERT INTO sources (name, type, base_url, schedule)
     VALUES ('uktenders', 'website', 'https://uktenders.gov.in', '*/10 * * * *')`,
  );
});

function makeProcessor() {
  const metrics = createMetrics({ version: 't', commit: 't' });
  const queue = new DbQueue(db, metrics, { pollIntervalMs: 200, concurrency: 5 });
  const { service } = createProcessorModule(db, { queue, registry: metrics.registry });
  const results = () => metrics.registry.getSingleMetricAsString('nivida_processor_tenders_total');
  return { queue, service, results };
}

const payload = (overrides: Record<string, unknown> = {}) => ({
  correlation_id: 'run-1',
  source_id: 1,
  external_id: '2026_UKPWD_1',
  title: 'Road work',
  organisation: 'PWD Uttarakhand',
  closing_at: '30-Dec-2026 03:00 PM',
  detail_url: 'https://uktenders.gov.in/t/1',
  document_urls: ['https://uktenders.gov.in/1.pdf', 'https://uktenders.gov.in/2.pdf'],
  collected_at: '2026-12-22T10:03:00Z',
  ...overrides,
});

async function tenderRows() {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT external_id, title, state, closing_at, status, current_version FROM tenders ORDER BY id`,
  );
  return rows;
}
const documentUrls = async () =>
  (await db.query<{ url: string }>('SELECT url FROM tender_documents ORDER BY id')).rows.map(
    (row) => row.url,
  );
const lastSeen = async () =>
  (await db.query<{ last_seen_at: Date }>('SELECT last_seen_at FROM tender_sources')).rows[0]
    ?.last_seen_at;

describe('processor on PostgreSQL', () => {
  it('a job from the queue saves a new tender with its source, version, documents and history', async () => {
    const { queue, results } = makeProcessor();
    await queue.start();
    await queue.publish('tender.collected', payload());
    await waitFor(async () => (await tenderRows()).length === 1);
    await queue.stop();

    expect(await tenderRows()).toEqual([
      {
        external_id: '2026_UKPWD_1',
        title: 'Road work',
        state: 'UK',
        closing_at: new Date('2026-12-30T09:30:00Z'),
        status: 'received',
        current_version: 1,
      },
    ]);
    expect(await documentUrls()).toEqual(payload().document_urls);
    const history = await db.query(
      'SELECT from_status, to_status, event FROM tender_status_history',
    );
    expect(history.rows).toEqual([
      { from_status: null, to_status: 'received', event: 'collected' },
    ]);
    const source = await db.query('SELECT source_id, tender_id, url FROM tender_sources');
    expect(source.rows).toEqual([
      { source_id: '1', tender_id: '1', url: 'https://uktenders.gov.in/t/1' },
    ]);
    expect(await results()).toContain('result="new"} 1');
  });

  it('the same job twice, also at the same time, saves one tender', async () => {
    const { service } = makeProcessor();
    const both = await Promise.all([
      service.handleCollected({ payload: payload() }),
      service.handleCollected({ payload: payload() }),
    ]);
    expect(both.every((result) => result.isOk())).toBe(true);
    expect(await tenderRows()).toHaveLength(1);
    expect(await documentUrls()).toHaveLength(2);
  });

  it('a change before the pipeline has finished updates the tender; an older job does not', async () => {
    const { service } = makeProcessor();
    await service.handleCollected({ payload: payload() });
    const newer = payload({
      closing_at: '06-Jan-2027 03:00 PM',
      document_urls: ['https://uktenders.gov.in/2.pdf', 'https://uktenders.gov.in/3.pdf'],
      collected_at: '2026-12-23T10:03:00Z',
    });
    expect((await service.handleCollected({ payload: newer })).isOk()).toBe(true);
    expect((await service.handleCollected({ payload: payload() })).isOk()).toBe(true);

    expect(await tenderRows()).toMatchObject([
      { closing_at: new Date('2027-01-06T09:30:00Z'), status: 'received', current_version: 1 },
    ]);
    expect(await documentUrls()).toEqual(newer.document_urls);
    expect(await lastSeen()).toEqual(new Date('2026-12-23T10:03:00Z'));
  });

  it('a change of an open tender goes to the dead letter queue and changes nothing', async () => {
    const { service } = makeProcessor();
    await service.handleCollected({ payload: payload() });
    await db.query("UPDATE tenders SET status = 'open'");

    const same = payload({ collected_at: '2026-12-23T10:03:00Z' });
    expect((await service.handleCollected({ payload: same })).isOk()).toBe(true);
    expect(await lastSeen()).toEqual(new Date('2026-12-23T10:03:00Z'));

    const changed = payload({ title: 'Road work 2', collected_at: '2026-12-24T10:03:00Z' });
    const result = await service.handleCollected({ payload: changed });
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: 'permanent' });
    expect(await tenderRows()).toMatchObject([{ title: 'Road work' }]);
    expect(await lastSeen()).toEqual(new Date('2026-12-23T10:03:00Z'));
  });

  it.each([
    ['a payload that is not valid', { title: '' }, /not valid: title/],
    ['an unknown source', { source_id: 99 }, /source 99 does not exist/],
  ])('%s is rejected for good', async (_name, overrides, message) => {
    const { service, results } = makeProcessor();
    const result = await service.handleCollected({ payload: payload(overrides) });
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: 'permanent' });
    expect(result._unsafeUnwrapErr().message).toMatch(message);
    expect(await tenderRows()).toEqual([]);
    expect(await results()).toContain('result="rejected"} 1');
  });

  it('the same title on two sources stays two tenders', async () => {
    await db.query(
      `INSERT INTO sources (name, type, base_url, schedule)
       VALUES ('cppp', 'website', 'https://eprocure.gov.in', '*/10 * * * *')`,
    );
    const { service } = makeProcessor();
    await service.handleCollected({ payload: payload() });
    await service.handleCollected({ payload: payload({ source_id: 2 }) });
    const { rows } = await db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM tenders GROUP BY fingerprint',
    );
    expect(rows).toEqual([{ n: 2 }]);
  });

  it('changeStatus saves an allowed move with its history and refuses others', async () => {
    const { service } = makeProcessor();
    await service.handleCollected({ payload: payload() });
    const change = (status: TenderStatus, event: TenderEvent) =>
      withTransaction(db, (tx) => service.changeStatus(tx, { id: 1, status }, event));

    expect((await change('received', 'pipeline_finished'))._unsafeUnwrap()).toBe('open');
    expect((await change('open', 'award_found')).isErr()).toBe(true);
    // The caller read an old status: the move is allowed from there, but the row has moved on.
    expect((await change('received', 'pipeline_failed')).isErr()).toBe(true);

    expect(await tenderRows()).toMatchObject([{ status: 'open' }]);
    const { rows } = await db.query('SELECT event FROM tender_status_history ORDER BY id');
    expect(rows).toEqual([{ event: 'collected' }, { event: 'pipeline_finished' }]);
  });
});

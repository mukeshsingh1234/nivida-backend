import { join } from 'node:path';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

import { createDb } from '../../../../src/database/db';
import type { Db } from '../../../../src/database/db';
import { runMigrations } from '../../../../src/database/migrator';
import { createCollectorModule } from '../../../../src/modules/collector';
import type { CollectorPlugin, FetchResult, RawTender } from '../../../../src/modules/collector';
import { createMetrics } from '../../../../src/shared/metrics/metrics';
import { DbQueue } from '../../../../src/shared/queue/db-queue';
import { startPostgres } from '../../../helpers/postgres';
import { silenceLogger } from '../../../helpers/silence-logger';

silenceLogger();

const NOW = new Date('2026-12-22T10:03:00Z');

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
  await db.query(
    'TRUNCATE sources, collection_runs, source_row_hashes, queue_jobs RESTART IDENTITY',
  );
});

/** A website plugin that answers the same result every time and counts its calls. */
function plugin(result: FetchResult | (() => Promise<FetchResult>)) {
  const p = {
    type: 'website' as const,
    calls: 0,
    fetch: () => {
      p.calls += 1;
      return typeof result === 'function' ? result() : Promise.resolve(result);
    },
    health: () => Promise.resolve('ok' as const),
  };
  return p satisfies CollectorPlugin;
}

function makeCollector(plugins: CollectorPlugin[], now = NOW) {
  const metrics = createMetrics({ version: 't', commit: 't' });
  return createCollectorModule(db, {
    jwtSecret: 'integration-test-secret-at-least-32-chars',
    queue: new DbQueue(db, metrics, { pollIntervalMs: 1000, concurrency: 1 }),
    registry: metrics.registry,
    plugins,
    now: () => now,
    sleep: () => Promise.resolve(true),
  });
}

/** A website source due one second before NOW. */
async function addDueSource(
  name = 'uktenders',
  fields: { runningSince?: Date; failures?: number } = {},
) {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO sources (name, type, base_url, schedule, next_run_at, running_since, consecutive_failures)
     VALUES ($1, 'website', 'https://uktenders.gov.in', '*/10 * * * *', $2, $3, $4) RETURNING id`,
    [name, new Date(NOW.getTime() - 1000), fields.runningSince ?? null, fields.failures ?? 0],
  );
  return Number(rows[0]?.id);
}

async function sourceRow(id: number) {
  const { rows } = await db.query<{
    active: boolean;
    next_run_at: Date | null;
    running_since: Date | null;
    consecutive_failures: number;
  }>('SELECT active, next_run_at, running_since, consecutive_failures FROM sources WHERE id = $1', [
    id,
  ]);
  return rows[0];
}

const tenders: RawTender[] = [
  {
    externalId: '2026_UKPWD_1',
    title: 'Road work',
    organisation: 'PWD',
    closingAt: null,
    detailUrl: null,
    documentUrls: [],
  },
];

describe('collector scheduler on PostgreSQL', () => {
  it('a good run writes collection_runs, tender.collected jobs and releases the source', async () => {
    const id = await addDueSource();
    const collector = makeCollector([plugin({ status: 'ok', tenders, httpStatus: 200 })]);

    await collector.service.tick();
    await collector.service.idle();

    const runs = await db.query(
      'SELECT status, detail, retried, found_count, new_count, http_status FROM collection_runs',
    );
    expect(runs.rows).toEqual([
      {
        status: 'ok',
        detail: 'ok',
        retried: false,
        found_count: 1,
        new_count: 1,
        http_status: 200,
      },
    ]);
    const jobs = await db.query<{ topic: string; payload: Record<string, unknown> }>(
      'SELECT topic, payload FROM queue_jobs',
    );
    expect(jobs.rows.map((j) => j.topic)).toContain('tender.collected');
    expect(jobs.rows[0]?.payload).toMatchObject({ source_id: id, external_id: '2026_UKPWD_1' });
    expect(await sourceRow(id)).toEqual({
      active: true,
      next_run_at: new Date('2026-12-22T10:10:00Z'),
      running_since: null,
      consecutive_failures: 0,
    });
  });

  it('a second run with the same rows publishes nothing; a changed row is published again', async () => {
    const id = await addDueSource();
    const run = async (rows: typeof tenders) => {
      await db.query('UPDATE sources SET next_run_at = $2 WHERE id = $1', [
        id,
        new Date(NOW.getTime() - 1000),
      ]);
      const collector = makeCollector([plugin({ status: 'ok', tenders: rows })]);
      await collector.service.tick();
      await collector.service.idle();
    };
    const jobCount = async () =>
      Number(
        (
          await db.query<{ n: string }>(
            "SELECT count(*) AS n FROM queue_jobs WHERE topic = 'tender.collected'",
          )
        ).rows[0]?.n,
      );

    await run(tenders);
    const afterFirst = await jobCount();
    await run(tenders);
    expect(await jobCount()).toBe(afterFirst);

    await run([{ ...tenders[0]!, closingAt: '06-Jan-2027 03:00 PM' }]);
    expect(await jobCount()).toBeGreaterThan(afterFirst);

    const counts = await db.query<{ found_count: number; new_count: number }>(
      'SELECT found_count, new_count FROM collection_runs ORDER BY id',
    );
    expect(counts.rows).toEqual([
      { found_count: 1, new_count: 1 },
      { found_count: 1, new_count: 0 },
      { found_count: 1, new_count: 1 },
    ]);
    const hashes = await db.query('SELECT external_id FROM source_row_hashes');
    expect(hashes.rows).toEqual([{ external_id: '2026_UKPWD_1' }]);
  });

  it('two schedulers ticking at once start only one run of a source', async () => {
    await addDueSource();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = plugin(async () => {
      await gate;
      return { status: 'ok', tenders: [] };
    });
    const a = makeCollector([slow]);
    const b = makeCollector([slow]);

    await Promise.all([a.service.tick(), b.service.tick()]);
    release();
    await Promise.all([a.service.idle(), b.service.idle()]);

    expect(slow.calls).toBe(1);
    const runs = await db.query('SELECT id FROM collection_runs');
    expect(runs.rowCount).toBe(1);
  });

  it('skips a due source that is still running and moves next_run_at', async () => {
    const id = await addDueSource('uktenders', { runningSince: new Date(NOW.getTime() - 60_000) });
    const p = plugin({ status: 'ok', tenders: [] });
    const collector = makeCollector([p]);
    await collector.service.tick();
    await collector.service.idle();
    expect(p.calls).toBe(0);
    expect((await sourceRow(id))?.next_run_at).toEqual(new Date('2026-12-22T10:10:00Z'));
  });

  it('frees a run that has been going for more than 30 minutes and runs the source', async () => {
    const id = await addDueSource('uktenders', {
      runningSince: new Date(NOW.getTime() - 31 * 60_000),
    });
    const p = plugin({ status: 'ok', tenders: [] });
    const collector = makeCollector([p]);
    await collector.service.tick();
    await collector.service.idle();
    expect(p.calls).toBe(1);
    expect((await sourceRow(id))?.running_since).toBeNull();
  });

  it('the 5th failure in a row pauses the source; a good run resets the count', async () => {
    const paused = await addDueSource('a', { failures: 4 });
    const recovered = await addDueSource('b', { failures: 3 });
    const failing = makeCollector([plugin({ status: 'blocked', tenders: [], httpStatus: 403 })]);
    await db.query('UPDATE sources SET next_run_at = NULL WHERE id = $1', [recovered]);
    await failing.service.tick();
    await failing.service.idle();
    expect(await sourceRow(paused)).toMatchObject({
      active: false,
      next_run_at: null,
      consecutive_failures: 5,
    });

    await db.query('UPDATE sources SET next_run_at = $2 WHERE id = $1', [
      recovered,
      new Date(NOW.getTime() - 1000),
    ]);
    const good = makeCollector([plugin({ status: 'ok', tenders: [] })]);
    await good.service.tick();
    await good.service.idle();
    expect(await sourceRow(recovered)).toMatchObject({ active: true, consecutive_failures: 0 });
  });

  it('an admin pause during a run is kept when the run finishes', async () => {
    const id = await addDueSource();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const collector = makeCollector([
      plugin(async () => {
        await gate;
        return { status: 'ok', tenders: [] };
      }),
    ]);
    await collector.service.tick();
    await collector.service.setSourceStatus(id, 'paused');
    release();
    await collector.service.idle();
    expect(await sourceRow(id)).toMatchObject({ active: false, next_run_at: null });
  });
});

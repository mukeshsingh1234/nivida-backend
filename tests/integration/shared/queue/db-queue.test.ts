import { join } from 'node:path';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

import { createDb, withTransaction } from '../../../../src/database/db';
import type { Db } from '../../../../src/database/db';
import { runMigrations } from '../../../../src/database/migrator';
import { createMetrics } from '../../../../src/shared/metrics/metrics';
import type { Metrics } from '../../../../src/shared/metrics/metrics';
import { DbQueue } from '../../../../src/shared/queue/db-queue';
import type { DbQueueOptions } from '../../../../src/shared/queue/db-queue';
import { JobError } from '../../../../src/shared/queue/queue';
import type { Job, JobHandler } from '../../../../src/shared/queue/queue';
import { err, ok } from '../../../../src/shared/utils/result';
import { startPostgres } from '../../../helpers/postgres';
import { silenceLogger } from '../../../helpers/silence-logger';
import { waitFor } from '../../../helpers/wait-for';

silenceLogger();

const MIGRATIONS = join(__dirname, '../../../../src/database/migrations');
/** Fast back-off so retries happen within the test. */
const FAST: DbQueueOptions = {
  pollIntervalMs: 50,
  concurrency: 5,
  backoffMs: [20, 20, 20, 20],
};

let container: StartedPostgreSqlContainer;
let db: Db;
let metrics: Metrics;
const queues: DbQueue[] = [];

beforeAll(async () => {
  container = await startPostgres();
  db = createDb({ connectionString: container.getConnectionUri(), max: 10 });
  await runMigrations(db, MIGRATIONS);
  await db.query('CREATE TABLE test_tenders (id INT PRIMARY KEY)');
}, 120_000);

afterAll(async () => {
  await db?.end();
  await container?.stop();
});

beforeEach(async () => {
  await db.query('TRUNCATE queue_jobs, test_tenders');
  metrics = createMetrics({ version: 't', commit: 't' });
});

afterEach(async () => {
  await Promise.all(queues.splice(0).map((queue) => queue.stop()));
});

function newQueue(options: Partial<DbQueueOptions> = {}): DbQueue {
  const queue = new DbQueue(db, metrics, { ...FAST, ...options });
  queues.push(queue);
  return queue;
}

type Row = { id: string; status: string; attempts: number; last_error: string | null };

async function jobs(): Promise<Row[]> {
  const { rows } = await db.query<Row>(
    'SELECT id, status, attempts, last_error FROM queue_jobs ORDER BY id',
  );
  return rows;
}

const payload = (n = 1) => ({ correlation_id: `test-${n}`, tender_id: n });
const succeed: JobHandler = async () => Promise.resolve(ok(undefined));

/** A handler that records every job it sees. */
function recorder(result: JobHandler = succeed) {
  const seen: Job[] = [];
  const handler: JobHandler = async (job) => {
    seen.push(job);
    return result(job);
  };
  return { seen, handler };
}

describe('DbQueue on PostgreSQL', () => {
  it('runs a published job and marks it done', async () => {
    const queue = newQueue();
    const { seen, handler } = recorder();
    queue.subscribe('tender.created', 'matcher', handler);
    await queue.start();

    await queue.publish('tender.created', payload(7));

    await waitFor(async () => (await jobs())[0]?.status === 'done', { what: 'job done' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      topic: 'tender.created',
      group: 'matcher',
      attempt: 1,
      payload: { correlation_id: 'test-7', tender_id: 7 },
    });
  });

  it('writes the job in the same transaction as the data change', async () => {
    const queue = newQueue();
    const { seen, handler } = recorder();
    queue.subscribe('tender.created', 'matcher', handler);
    await queue.start();

    await withTransaction(db, async (tx) => {
      await tx.query('INSERT INTO test_tenders VALUES (1)');
      await queue.publish('tender.created', payload(1), tx);
      return err('rolled back on purpose');
    });
    await withTransaction(db, async (tx) => {
      await tx.query('INSERT INTO test_tenders VALUES (2)');
      await queue.publish('tender.created', payload(2), tx);
      return ok(undefined);
    });

    await waitFor(() => seen.length === 1, { what: 'committed job' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(seen.map((job) => job.payload.tender_id)).toEqual([2]);
    expect(await jobs()).toHaveLength(1);
  });

  it('does not run a job before its transaction commits', async () => {
    const queue = newQueue();
    const { seen, handler } = recorder();
    queue.subscribe('tender.created', 'matcher', handler);
    await queue.start();

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await queue.publish('tender.created', payload(3), client);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(seen).toHaveLength(0);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await waitFor(() => seen.length === 1, { what: 'job after commit' });
  });

  it('gives every subscribed group its own copy of the job', async () => {
    const queue = newQueue();
    const matcher = recorder();
    const notifier = recorder();
    queue.subscribe('tender.amended', 'matcher', matcher.handler);
    queue.subscribe('tender.amended', 'notifier', notifier.handler);
    await queue.start();

    await queue.publish('tender.amended', payload(5));

    await waitFor(() => matcher.seen.length === 1 && notifier.seen.length === 1, {
      what: 'both groups',
    });
    // The handlers have run; the queue writes done just after that.
    await waitFor(async () => (await jobs()).every((row) => row.status === 'done'), {
      what: 'both jobs done',
    });
    expect(await jobs()).toHaveLength(2);
  });

  it('retries a failing job with back-off and keeps the last error', async () => {
    const queue = newQueue();
    let calls = 0;
    queue.subscribe('match.found', 'notifier', async () => {
      calls += 1;
      return Promise.resolve(
        calls < 3 ? err(JobError.retryable(`timeout ${calls}`)) : ok(undefined),
      );
    });
    await queue.start();

    await queue.publish('match.found', payload());

    await waitFor(async () => (await jobs())[0]?.status === 'done', { what: 'retried job' });
    expect(calls).toBe(3);
    expect((await jobs())[0]).toMatchObject({ attempts: 3, last_error: null });
    const text = await metrics.registry.getSingleMetricAsString(
      'nivida_queue_jobs_processed_total',
    );
    expect(text).toContain('topic="match.found",outcome="retry"} 2');
    expect(text).toContain('topic="match.found",outcome="success"} 1');
  });

  it('waits the back-off time before the next attempt', async () => {
    const queue = newQueue({ backoffMs: [60_000] });
    const { seen, handler } = recorder(async () =>
      Promise.resolve(err(JobError.retryable('down'))),
    );
    queue.subscribe('match.found', 'notifier', handler);
    await queue.start();

    await queue.publish('match.found', payload());

    await waitFor(async () => (await jobs())[0]?.attempts === 1, { what: 'first attempt' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(seen).toHaveLength(1);
    const { rows } = await db.query<{ wait: number }>(
      'SELECT EXTRACT(EPOCH FROM next_run_at - now())::float8 AS wait FROM queue_jobs',
    );
    expect(rows[0]?.wait).toBeGreaterThan(50);
  });

  it('makes the job dead after 5 failed attempts (DLQ)', async () => {
    const queue = newQueue();
    const { seen, handler } = recorder(async () =>
      Promise.resolve(err(JobError.retryable('WhatsApp 131026: message undeliverable'))),
    );
    queue.subscribe('match.found', 'notifier', handler);
    await queue.start();

    await queue.publish('match.found', payload());

    await waitFor(async () => (await jobs())[0]?.status === 'dead', { what: 'dead job' });
    expect(seen.map((job) => job.attempt)).toEqual([1, 2, 3, 4, 5]);
    expect((await jobs())[0]).toMatchObject({
      attempts: 5,
      last_error: 'WhatsApp 131026: message undeliverable',
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(seen).toHaveLength(5);
  });

  it('sends a job with a permanent error straight to dead', async () => {
    const queue = newQueue();
    const { seen, handler } = recorder(async () =>
      Promise.resolve(err(JobError.permanent('payload has no tender_id'))),
    );
    queue.subscribe('tender.created', 'matcher', handler);
    await queue.start();

    await queue.publish('tender.created', payload());

    await waitFor(async () => (await jobs())[0]?.status === 'dead', { what: 'dead job' });
    expect(seen).toHaveLength(1);
    expect((await jobs())[0]).toMatchObject({
      attempts: 1,
      last_error: 'payload has no tender_id',
    });
  });

  describe('restart recovery', () => {
    it('runs jobs that were published while no dispatcher was running', async () => {
      const before = newQueue();
      before.subscribe('tender.created', 'matcher', succeed);
      await before.publish('tender.created', payload(1));
      await before.publish('tender.created', payload(2));

      const after = newQueue();
      const { seen, handler } = recorder();
      after.subscribe('tender.created', 'matcher', handler);
      await after.start();

      await waitFor(() => seen.length === 2, { what: 'jobs from before the start' });
    });

    it('takes back a job whose process died mid-run and runs it again', async () => {
      // The state a crashed process leaves behind: the job is running, its lease is old.
      await db.query(
        `INSERT INTO queue_jobs (topic, consumer_group, payload, status, attempts, locked_at)
         VALUES ('tender.created', 'matcher', '{"correlation_id":"crash-1","tender_id":1}',
                 'running', 1, now() - interval '11 minutes')`,
      );

      const restarted = newQueue();
      const { seen, handler } = recorder();
      restarted.subscribe('tender.created', 'matcher', handler);
      await restarted.start();

      await waitFor(async () => (await jobs())[0]?.status === 'done', {
        what: 'job finished after restart',
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.attempt).toBe(2);
    });

    it('leaves a running job alone while its lease is still valid', async () => {
      await db.query(
        `INSERT INTO queue_jobs (topic, consumer_group, payload, status, attempts, locked_at)
         VALUES ('tender.created', 'matcher', '{"correlation_id":"busy"}', 'running', 1, now())`,
      );
      const queue = newQueue();
      const { seen, handler } = recorder();
      queue.subscribe('tender.created', 'matcher', handler);
      await queue.start();

      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(seen).toHaveLength(0);
      expect((await jobs())[0]?.status).toBe('running');
    });

    it('makes a crashed job dead if that was its last attempt', async () => {
      await db.query(
        `INSERT INTO queue_jobs (topic, consumer_group, payload, status, attempts, locked_at)
         VALUES ('tender.created', 'matcher', '{"correlation_id":"x"}', 'running', 5,
                 now() - interval '11 minutes')`,
      );
      const queue = newQueue();
      queue.subscribe('tender.created', 'matcher', succeed);
      await queue.start();

      expect((await jobs())[0]).toMatchObject({
        status: 'dead',
        last_error: 'lease expired: the process running this job stopped',
      });
    });

    it('hands jobs published before any group subscribed to the groups that exist at start', async () => {
      const producerOnly = newQueue();
      await producerOnly.publish('tender.collected', payload(9));
      const { rows } = await db.query('SELECT consumer_group FROM queue_jobs');
      expect(rows).toEqual([{ consumer_group: null }]);

      const consumer = newQueue();
      const a = recorder();
      const b = recorder();
      consumer.subscribe('tender.collected', 'processor', a.handler);
      consumer.subscribe('tender.collected', 'audit', b.handler);
      await consumer.start();

      await waitFor(() => a.seen.length === 1 && b.seen.length === 1, { what: 'routed jobs' });
      expect(a.seen[0]?.payload).toEqual(payload(9));
    });
  });

  it('never gives the same job to two dispatchers', async () => {
    const counts = new Map<number, number>();
    const handler: JobHandler = async (job) => {
      counts.set(job.id, (counts.get(job.id) ?? 0) + 1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return ok(undefined);
    };
    const first = newQueue();
    const second = newQueue();
    first.subscribe('tender.created', 'matcher', handler);
    second.subscribe('tender.created', 'matcher', handler);

    for (let n = 0; n < 40; n += 1) await first.publish('tender.created', payload(n));
    await Promise.all([first.start(), second.start()]);

    await waitFor(async () => (await jobs()).every((row) => row.status === 'done'), {
      what: 'all jobs done',
    });
    expect(counts.size).toBe(40);
    expect([...counts.values()].every((count) => count === 1)).toBe(true);
  });

  it('reports pending jobs and the oldest waiting age per topic', async () => {
    const queue = newQueue({ pollIntervalMs: 50 });
    queue.subscribe('feedback.received', 'matcher', succeed);
    // Published but its group is not running here, so it stays pending.
    await db.query(
      `INSERT INTO queue_jobs (topic, consumer_group, payload, next_run_at)
       VALUES ('tender.created', 'other', '{"correlation_id":"x"}', now() - interval '90 seconds')`,
    );
    await queue.start();

    await waitFor(
      async () =>
        (await metrics.registry.getSingleMetricAsString('nivida_queue_jobs_pending')).includes(
          'topic="tender.created"} 1',
        ),
      { what: 'pending gauge' },
    );
    const age = await metrics.registry.getSingleMetricAsString(
      'nivida_queue_oldest_pending_age_seconds',
    );
    const seconds = Number(/topic="tender.created"} ([\d.]+)/.exec(age)?.[1]);
    expect(seconds).toBeGreaterThanOrEqual(90);
  });

  it('stop() waits for running jobs to finish', async () => {
    const queue = newQueue();
    let finished = false;
    queue.subscribe('tender.created', 'matcher', async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      finished = true;
      return ok(undefined);
    });
    await queue.start();
    await queue.publish('tender.created', payload());
    await waitFor(async () => (await jobs())[0]?.status === 'running', { what: 'running job' });

    await queue.stop();

    expect(finished).toBe(true);
    expect((await jobs())[0]?.status).toBe('done');
  });
});

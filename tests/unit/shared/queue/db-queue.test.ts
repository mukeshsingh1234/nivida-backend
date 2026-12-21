import type { Db } from '../../../../src/database/db';
import { createMetrics } from '../../../../src/shared/metrics/metrics';
import { DbQueue } from '../../../../src/shared/queue/db-queue';
import { JobError } from '../../../../src/shared/queue/queue';
import type { JobHandler } from '../../../../src/shared/queue/queue';
import type { JobRow, QueueRepository } from '../../../../src/shared/queue/queue.repository';
import { getLogContext } from '../../../../src/shared/utils/logger';
import { err, ok } from '../../../../src/shared/utils/result';
import { silenceLogger } from '../../../helpers/silence-logger';

silenceLogger();

/** A repository that hands out the given rows once and records what happened to them. */
function fakeRepo(rows: JobRow[]) {
  let queue = [...rows];
  return {
    insertJobs: jest.fn(async () => Promise.resolve()),
    routeUnassigned: jest.fn(async () => Promise.resolve(0)),
    releaseExpired: jest.fn(async () => Promise.resolve(0)),
    pendingStats: jest.fn(async () => Promise.resolve([])),
    claimDue: jest.fn(async (_keys: readonly string[], limit: number) => {
      const taken = queue.slice(0, limit);
      queue = queue.slice(limit);
      return Promise.resolve(taken);
    }),
    markDone: jest.fn(async () => Promise.resolve()),
    markRetry: jest.fn(async () => Promise.resolve()),
    markDead: jest.fn(async () => Promise.resolve()),
  };
}

/** No real database: LISTEN fails, so the queue runs on wake-ups only. */
const fakeDb = { connect: () => Promise.reject(new Error('no db in unit tests')) } as unknown as Db;

const aJob = (overrides: Partial<JobRow> = {}): JobRow => ({
  id: 1,
  topic: 'tender.created',
  group: 'matcher',
  payload: { correlation_id: 'run-42', tender_id: 9812 },
  attempts: 1,
  lockToken: '6f1c2b0e-8d1a-4c55-9a43-1f0e2d3c4b5a',
  ...overrides,
});

async function runOne(row: JobRow, handler: JobHandler) {
  const repo = fakeRepo([row]);
  const metrics = createMetrics({ version: 't', commit: 't' });
  const queue = new DbQueue(
    fakeDb,
    metrics,
    { pollIntervalMs: 60_000, concurrency: 2 },
    repo as unknown as QueueRepository,
  );
  const done = new Promise<void>((resolve) => {
    const settle = () => resolve();
    repo.markDone.mockImplementation(() => Promise.resolve(settle()));
    repo.markRetry.mockImplementation(() => Promise.resolve(settle()));
    repo.markDead.mockImplementation(() => Promise.resolve(settle()));
  });
  queue.subscribe('tender.created', 'matcher', handler);
  await queue.start();
  await done;
  await queue.stop();
  const processed = await metrics.registry.getSingleMetricAsString(
    'nivida_queue_jobs_processed_total',
  );
  return { repo, processed };
}

describe('DbQueue job outcomes', () => {
  it('marks the job done when the handler returns Ok', async () => {
    const { repo, processed } = await runOne(aJob(), async () => Promise.resolve(ok(undefined)));
    expect(repo.markDone).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
    expect(processed).toContain('topic="tender.created",outcome="success"} 1');
  });

  it('schedules a retry in 30 s after a retryable error on the first attempt', async () => {
    const { repo, processed } = await runOne(aJob({ attempts: 1 }), async () =>
      Promise.resolve(err(JobError.retryable('AI API timed out'))),
    );
    expect(repo.markRetry).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1 }),
      30_000,
      'AI API timed out',
    );
    expect(processed).toContain('outcome="retry"} 1');
  });

  it('treats a thrown error as retryable', async () => {
    const { repo } = await runOne(aJob({ attempts: 2 }), async () => {
      await Promise.resolve();
      throw new Error('connection reset');
    });
    expect(repo.markRetry).toHaveBeenCalledWith(expect.anything(), 120_000, 'connection reset');
  });

  it('sends the job straight to dead on a permanent error', async () => {
    const { repo, processed } = await runOne(aJob({ attempts: 1 }), async () =>
      Promise.resolve(err(JobError.permanent('tender 9812 does not exist'))),
    );
    expect(repo.markDead).toHaveBeenCalledWith(expect.anything(), 'tender 9812 does not exist');
    expect(repo.markRetry).not.toHaveBeenCalled();
    expect(processed).toContain('outcome="dead"} 1');
  });

  it('makes the job dead when the 5th attempt fails', async () => {
    const { repo } = await runOne(aJob({ attempts: 5 }), async () =>
      Promise.resolve(err(JobError.retryable('still failing'))),
    );
    expect(repo.markDead).toHaveBeenCalledWith(expect.anything(), 'still failing');
  });

  it('gives the handler the attempt number and logs with the correlation_id', async () => {
    let seen: unknown;
    let attempt = 0;
    await runOne(aJob({ attempts: 3 }), async (job) => {
      seen = getLogContext();
      attempt = job.attempt;
      return Promise.resolve(ok(undefined));
    });
    expect(seen).toEqual({ correlation_id: 'run-42' });
    expect(attempt).toBe(3);
  });
});

describe('DbQueue subscribe', () => {
  const make = () =>
    new DbQueue(
      fakeDb,
      createMetrics({ version: 't', commit: 't' }),
      { pollIntervalMs: 60_000, concurrency: 1 },
      fakeRepo([]) as unknown as QueueRepository,
    );
  const handler: JobHandler = async () => Promise.resolve(ok(undefined));

  it('rejects the same topic and group twice', () => {
    const queue = make();
    queue.subscribe('match.found', 'notifier', handler);
    expect(() => queue.subscribe('match.found', 'notifier', handler)).toThrow(
      'match.found/notifier is already subscribed',
    );
  });

  it('rejects subscribe after start', async () => {
    const queue = make();
    await queue.start();
    expect(() => queue.subscribe('match.found', 'notifier', handler)).toThrow(/before start/);
    await queue.stop();
  });
});

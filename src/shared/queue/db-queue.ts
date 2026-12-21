import type { Db, DbClient } from '../../database/db';
import type { Metrics } from '../metrics/metrics';
import { logger, runWithLogContext } from '../utils/logger';
import { BACKOFF_MS, MAX_ATTEMPTS, nextRetry } from './backoff';
import { JobError } from './queue';
import type { Job, JobHandler, JobPayload, Queue, Topic } from './queue';
import { QUEUE_CHANNEL, QueueRepository } from './queue.repository';
import type { JobRow } from './queue.repository';

export type DbQueueOptions = {
  /** How often to look for due jobs when no NOTIFY arrives (retries, missed notifications). */
  pollIntervalMs: number;
  /** Jobs run at the same time in this process. */
  concurrency: number;
  /** A running job older than this is treated as crashed and taken back. */
  leaseMs?: number;
  /** Override the back-off schedule (tests). */
  backoffMs?: readonly number[];
};

const DEFAULT_LEASE_MS = 10 * 60_000;

type Subscription = { topic: Topic; group: string; handler: JobHandler };
type Outcome = 'success' | 'retry' | 'dead';

const keyOf = (topic: string, group: string): string => `${topic}/${group}`;

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * The in-process queue, persisted in queue_jobs (backend-lld.md, Queue Interface).
 * At-least-once: a job can run twice (for example after a crash), so handlers are idempotent.
 * Only app/server code creates it; everything else uses the Queue interface.
 */
export class DbQueue implements Queue {
  private readonly repo: QueueRepository;
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly running = new Set<Promise<void>>();
  private readonly leaseMs: number;
  private readonly backoffMs: readonly number[];
  private listener: DbClient | undefined;
  private timer: NodeJS.Timeout | undefined;
  private started = false;
  private stopping = false;
  private pumping = false;
  private pumpAgain = false;

  constructor(
    private readonly db: Db,
    private readonly metrics: Metrics,
    private readonly options: DbQueueOptions,
    repo?: QueueRepository,
  ) {
    this.repo = repo ?? new QueueRepository(db);
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.backoffMs = options.backoffMs ?? BACKOFF_MS;
  }

  async publish(topic: Topic, payload: JobPayload, tx?: DbClient): Promise<void> {
    await this.repo.insertJobs(tx ?? this.db, topic, this.groupsOf(topic), payload);
    // Without tx the row is committed already; with tx, NOTIFY wakes us when it commits.
    if (!tx) this.wake();
  }

  subscribe(topic: Topic, group: string, handler: JobHandler): void {
    if (this.started) throw new Error('subscribe() must be called before start()');
    const key = keyOf(topic, group);
    if (this.subscriptions.has(key)) throw new Error(`${key} is already subscribed`);
    this.subscriptions.set(key, { topic, group, handler });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    const released = await this.repo.releaseExpired(this.leaseMs, MAX_ATTEMPTS);
    for (const topic of new Set([...this.subscriptions.values()].map((s) => s.topic))) {
      const routed = await this.repo.routeUnassigned(topic, this.groupsOf(topic));
      if (routed > 0) logger.info('queue routed earlier jobs', { topic, jobs: routed });
    }
    if (released > 0) logger.warn('queue took back jobs of a stopped process', { released });
    await this.listen();
    this.timer = setInterval(() => this.tick(), this.options.pollIntervalMs);
    this.timer.unref();
    this.wake();
    logger.info('queue started', { subscriptions: [...this.subscriptions.keys()] });
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await this.unlisten();
    await Promise.allSettled([...this.running]);
    this.started = false;
    logger.info('queue stopped');
  }

  private groupsOf(topic: Topic): string[] {
    return [...this.subscriptions.values()].filter((s) => s.topic === topic).map((s) => s.group);
  }

  /** Poll: take back crashed jobs, refresh gauges, then look for due jobs. */
  private tick(): void {
    void this.safely('queue tick failed', async () => {
      await this.repo.releaseExpired(this.leaseMs, MAX_ATTEMPTS);
      await this.refreshGauges();
      if (!this.listener) await this.listen();
    });
    this.wake();
  }

  /** Runs the claim loop; if it is already running, makes it go round once more. */
  private wake(): void {
    if (!this.started || this.stopping || this.subscriptions.size === 0) return;
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    void this.safely('queue dispatch failed', () => this.pump()).finally(() => {
      this.pumping = false;
    });
  }

  private async pump(): Promise<void> {
    do {
      this.pumpAgain = false;
      const free = this.options.concurrency - this.running.size;
      if (free <= 0 || this.stopping) return;
      const jobs = await this.repo.claimDue([...this.subscriptions.keys()], free);
      // If saving the result fails (DB down), the job stays running and the lease takes it back.
      for (const job of jobs) this.track(this.safely('queue job failed', () => this.runJob(job)));
      if (jobs.length === free) this.pumpAgain = true;
    } while (this.pumpAgain && !this.stopping);
  }

  private track(run: Promise<void>): void {
    this.running.add(run);
    void run.finally(() => {
      this.running.delete(run);
      this.wake();
    });
  }

  private async runJob(row: JobRow): Promise<void> {
    const subscription = this.subscriptions.get(keyOf(row.topic, row.group));
    if (!subscription) return; // cannot happen: we only claim subscribed keys
    const job: Job = {
      id: row.id,
      topic: subscription.topic,
      group: row.group,
      payload: row.payload,
      attempt: row.attempts,
    };
    const context = { correlation_id: row.payload.correlation_id };
    await runWithLogContext(context, async () => {
      const stopTimer = this.metrics.queueJobDuration.startTimer({ topic: row.topic });
      let failure: JobError | undefined;
      try {
        const result = await subscription.handler(job);
        if (result.isErr()) failure = result.error;
      } catch (error) {
        failure = JobError.retryable(describe(error), error);
      }
      stopTimer();
      const outcome = await this.settle(row, failure);
      this.metrics.queueJobsProcessed.inc({ topic: row.topic, outcome });
    });
  }

  private async settle(row: JobRow, failure: JobError | undefined): Promise<Outcome> {
    const log = { job_id: row.id, topic: row.topic, group: row.group, attempt: row.attempts };
    if (!failure) {
      await this.repo.markDone(row);
      return 'success';
    }
    const decision =
      failure.kind === 'permanent'
        ? ({ kind: 'dead' } as const)
        : nextRetry(row.attempts, this.backoffMs, MAX_ATTEMPTS);
    if (decision.kind === 'dead') {
      await this.repo.markDead(row, failure.message);
      logger.error('queue job is dead', { ...log, kind: failure.kind, error: failure.message });
      return 'dead';
    }
    await this.repo.markRetry(row, decision.delayMs, failure.message);
    logger.warn('queue job will be retried', {
      ...log,
      retry_in_ms: decision.delayMs,
      error: failure.message,
    });
    return 'retry';
  }

  private async refreshGauges(): Promise<void> {
    const stats = await this.repo.pendingStats();
    this.metrics.queueJobsPending.reset();
    this.metrics.queueOldestPendingAge.reset();
    for (const { topic, pending, oldestDueAgeSeconds } of stats) {
      this.metrics.queueJobsPending.set({ topic }, pending);
      this.metrics.queueOldestPendingAge.set({ topic }, oldestDueAgeSeconds);
    }
  }

  /** A dedicated connection that LISTENs, so a commit wakes the dispatcher at once. */
  private async listen(): Promise<void> {
    if (this.listener || this.stopping) return;
    try {
      const client = await this.db.connect();
      client.on('notification', () => this.wake());
      client.on('error', (error) => {
        logger.warn('queue listener lost its connection; polling until it is back', { error });
        this.listener = undefined;
        client.release(error);
      });
      await client.query(`LISTEN ${QUEUE_CHANNEL}`);
      this.listener = client;
    } catch (error) {
      logger.warn('queue could not LISTEN; polling only', { error: describe(error) });
    }
  }

  private async unlisten(): Promise<void> {
    const client = this.listener;
    this.listener = undefined;
    if (!client) return;
    try {
      await client.query(`UNLISTEN ${QUEUE_CHANNEL}`);
      client.release();
    } catch (error) {
      client.release(error instanceof Error ? error : true);
    }
  }

  private async safely(message: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      if (!this.stopping) logger.error(message, { error: describe(error) });
    }
  }
}

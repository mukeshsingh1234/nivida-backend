import type { Db, DbClient } from '../../database/db';
import type { JobPayload } from './queue';

/** Postgres channel; a NOTIFY on it wakes the dispatcher. Delivered only when the tx commits. */
export const QUEUE_CHANNEL = 'queue_jobs';

export type JobRow = {
  id: number;
  topic: string;
  group: string;
  payload: JobPayload;
  attempts: number;
  /** Proves this run still owns the job (see markDone). */
  lockToken: string;
};

export type PendingStats = { topic: string; pending: number; oldestDueAgeSeconds: number };

export type DeadJob = {
  id: number;
  topic: string;
  attempts: number;
  lastError: string | null;
  failedAt: Date;
};

type Executor = Db | DbClient;

/** The only SQL of the queue. Times come from the database clock (UTC), never the app's. */
export class QueueRepository {
  constructor(private readonly db: Db) {}

  /** One row per group, or one row with consumer_group NULL when no group is subscribed yet. */
  async insertJobs(
    executor: Executor,
    topic: string,
    groups: readonly string[],
    payload: JobPayload,
  ): Promise<void> {
    const targets: (string | null)[] = groups.length > 0 ? [...groups] : [null];
    await executor.query(
      `INSERT INTO queue_jobs (topic, consumer_group, payload)
       SELECT $1, g, $3::jsonb FROM unnest($2::text[]) AS g`,
      [topic, targets, JSON.stringify(payload)],
    );
    await executor.query('SELECT pg_notify($1, $2)', [QUEUE_CHANNEL, topic]);
  }

  /** Copies jobs published before anyone subscribed to every group that exists now. */
  async routeUnassigned(topic: string, groups: readonly string[]): Promise<number> {
    const { rowCount } = await this.db.query(
      `WITH taken AS (
         DELETE FROM queue_jobs WHERE topic = $1 AND consumer_group IS NULL
         RETURNING payload, created_at
       )
       INSERT INTO queue_jobs (topic, consumer_group, payload, created_at)
       SELECT $1, g, taken.payload, taken.created_at
       FROM taken CROSS JOIN unnest($2::text[]) AS g`,
      [topic, groups],
    );
    return rowCount ?? 0;
  }

  /**
   * Takes up to `limit` due jobs for the given topic/group keys ("topic/group") and marks them
   * running. SKIP LOCKED means two dispatchers never take the same job.
   */
  async claimDue(keys: readonly string[], limit: number): Promise<JobRow[]> {
    const { rows } = await this.db.query<{
      id: string;
      topic: string;
      consumer_group: string;
      payload: JobPayload;
      attempts: number;
      lock_token: string;
    }>(
      `UPDATE queue_jobs
       SET status = 'running', locked_at = now(), lock_token = gen_random_uuid(),
           attempts = attempts + 1, updated_at = now()
       WHERE id IN (
         SELECT id FROM queue_jobs
         WHERE status = 'pending' AND next_run_at <= now()
           AND (topic || '/' || consumer_group) = ANY($1::text[])
         ORDER BY next_run_at, id
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, topic, consumer_group, payload, attempts, lock_token`,
      [keys, limit],
    );
    return rows.map((row) => ({
      id: Number(row.id),
      topic: row.topic,
      group: row.consumer_group,
      payload: row.payload,
      attempts: row.attempts,
      lockToken: row.lock_token,
    }));
  }

  /*
   * The three updates below only touch the row if this run still owns it (same lock_token).
   * A token, not locked_at: Postgres keeps microseconds, a JS Date only milliseconds.
   * If the lease expired and another dispatcher took the job, a late result is ignored.
   */

  async markDone(job: JobRow): Promise<void> {
    await this.db.query(
      `UPDATE queue_jobs
       SET status = 'done', locked_at = NULL, lock_token = NULL, last_error = NULL, updated_at = now()
       WHERE id = $1 AND status = 'running' AND lock_token = $2`,
      [job.id, job.lockToken],
    );
  }

  async markRetry(job: JobRow, delayMs: number, error: string): Promise<void> {
    await this.db.query(
      `UPDATE queue_jobs
       SET status = 'pending', locked_at = NULL, lock_token = NULL, last_error = $3,
           updated_at = now(), next_run_at = now() + make_interval(secs => $4::double precision / 1000)
       WHERE id = $1 AND status = 'running' AND lock_token = $2`,
      [job.id, job.lockToken, error, delayMs],
    );
  }

  async markDead(job: JobRow, error: string): Promise<void> {
    await this.db.query(
      `UPDATE queue_jobs
       SET status = 'dead', locked_at = NULL, lock_token = NULL, last_error = $3, updated_at = now()
       WHERE id = $1 AND status = 'running' AND lock_token = $2`,
      [job.id, job.lockToken, error],
    );
  }

  /**
   * Running jobs whose lease ran out belong to a process that died. They go back to pending,
   * or to dead if that was already their last attempt. Returns how many were taken back.
   */
  async releaseExpired(leaseMs: number, maxAttempts: number): Promise<number> {
    const { rowCount } = await this.db.query(
      `UPDATE queue_jobs
       SET status = CASE WHEN attempts >= $2 THEN 'dead'::queue_job_status
                         ELSE 'pending'::queue_job_status END,
           locked_at = NULL, lock_token = NULL, next_run_at = now(), updated_at = now(),
           last_error = 'lease expired: the process running this job stopped'
       WHERE status = 'running'
         AND locked_at < now() - make_interval(secs => $1::double precision / 1000)`,
      [leaseMs, maxAttempts],
    );
    return rowCount ?? 0;
  }

  /** The dead letter queue, newest first, for the admin page. */
  async listDead(limit: number, topic?: string): Promise<DeadJob[]> {
    const { rows } = await this.db.query<{
      id: string;
      topic: string;
      attempts: number;
      last_error: string | null;
      updated_at: Date;
    }>(
      `SELECT id, topic, attempts, last_error, updated_at FROM queue_jobs
       WHERE status = 'dead' AND ($2::text IS NULL OR topic = $2)
       ORDER BY updated_at DESC, id DESC LIMIT $1`,
      [limit, topic ?? null],
    );
    return rows.map((row) => ({
      id: Number(row.id),
      topic: row.topic,
      attempts: row.attempts,
      lastError: row.last_error,
      failedAt: row.updated_at,
    }));
  }

  /** Gives a dead job all its attempts again. False when it is not dead. */
  async replayDead(id: number): Promise<boolean> {
    const { rows } = await this.db.query<{ topic: string }>(
      `UPDATE queue_jobs SET status = 'pending', attempts = 0, next_run_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'dead' RETURNING topic`,
      [id],
    );
    if (!rows[0]) return false;
    await this.db.query('SELECT pg_notify($1, $2)', [QUEUE_CHANNEL, rows[0].topic]);
    return true;
  }

  async exists(id: number): Promise<boolean> {
    const { rowCount } = await this.db.query('SELECT 1 FROM queue_jobs WHERE id = $1', [id]);
    return (rowCount ?? 0) > 0;
  }

  async counts(): Promise<{ pending: number; dead: number }> {
    const { rows } = await this.db.query<{ pending: string; dead: string }>(
      `SELECT count(*) FILTER (WHERE status = 'pending') AS pending,
              count(*) FILTER (WHERE status = 'dead') AS dead
       FROM queue_jobs WHERE status IN ('pending', 'dead')`,
    );
    return { pending: Number(rows[0]!.pending), dead: Number(rows[0]!.dead) };
  }

  /** For nivida_queue_jobs_pending and nivida_queue_oldest_pending_age_seconds. */
  async pendingStats(): Promise<PendingStats[]> {
    const { rows } = await this.db.query<{ topic: string; pending: string; oldest: number | null }>(
      `SELECT topic, count(*) AS pending,
              EXTRACT(EPOCH FROM now() - min(next_run_at) FILTER (WHERE next_run_at <= now()))::float8
                AS oldest
       FROM queue_jobs WHERE status = 'pending' GROUP BY topic`,
    );
    return rows.map((row) => ({
      topic: row.topic,
      pending: Number(row.pending),
      oldestDueAgeSeconds: Math.max(0, row.oldest ?? 0),
    }));
  }
}

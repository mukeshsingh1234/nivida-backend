import type { Db, DbClient } from '../../database/db';
import type {
  BreakerRules,
  CollectionRun,
  DueSource,
  NewRun,
  NewSource,
  ResponseStatus,
  RunCursor,
  RunStatus,
  Source,
  SourceAfterRun,
  SourceType,
} from './collector.types';

type SourceRow = {
  id: string;
  name: string;
  type: SourceType;
  base_url: string;
  config_json: Record<string, unknown>;
  schedule: string;
  active: boolean;
  next_run_at: Date | null;
  last_success_at: Date | null;
  last_run_status: RunStatus | null;
  last_run_found: number | null;
  last_run_new: number | null;
};

type RunRow = {
  id: string;
  started_at: Date;
  finished_at: Date;
  status: RunStatus;
  detail: ResponseStatus | null;
  found_count: number;
  new_count: number;
  error: string | null;
};

const UNIQUE_VIOLATION = '23505';

/** A source with its newest run and its last good run. */
const SOURCE_SELECT = `
  SELECT s.id, s.name, s.type, s.base_url, s.config_json, s.schedule, s.active, s.next_run_at,
         lr.status AS last_run_status, lr.found_count AS last_run_found,
         lr.new_count AS last_run_new,
         (SELECT max(ok.finished_at) FROM collection_runs ok
           WHERE ok.source_id = s.id AND ok.status = 'ok') AS last_success_at
  FROM sources s
  LEFT JOIN LATERAL (
    SELECT r.status, r.found_count, r.new_count FROM collection_runs r
    WHERE r.source_id = s.id ORDER BY r.started_at DESC, r.id DESC LIMIT 1
  ) lr ON true`;

function toSource(row: SourceRow): Source {
  return {
    id: Number(row.id),
    name: row.name,
    type: row.type,
    baseUrl: row.base_url,
    settings: row.config_json,
    schedule: row.schedule,
    active: row.active,
    nextRunAt: row.next_run_at,
    lastSuccessAt: row.last_success_at,
    lastRun: row.last_run_status
      ? {
          status: row.last_run_status,
          found: row.last_run_found ?? 0,
          new: row.last_run_new ?? 0,
        }
      : null,
  };
}

function toRun(row: RunRow): CollectionRun {
  return {
    id: Number(row.id),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status,
    detail: row.detail,
    found: row.found_count,
    new: row.new_count,
    error: row.error,
  };
}

/** sources, collection_runs and source_row_hashes. Only this file has collector SQL. */
export class CollectorRepository {
  constructor(private readonly db: Db) {}

  async listSources(): Promise<Source[]> {
    const { rows } = await this.db.query<SourceRow>(`${SOURCE_SELECT} ORDER BY s.id`);
    return rows.map(toSource);
  }

  async findSource(id: number): Promise<Source | undefined> {
    const { rows } = await this.db.query<SourceRow>(`${SOURCE_SELECT} WHERE s.id = $1`, [id]);
    return rows[0] ? toSource(rows[0]) : undefined;
  }

  /** Returns 'name_taken' when another source already has the name. */
  async createSource(source: NewSource, nextRunAt: Date): Promise<Source | 'name_taken'> {
    try {
      const { rows } = await this.db.query<{ id: string }>(
        `INSERT INTO sources (name, type, base_url, config_json, schedule, next_run_at)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [source.name, source.type, source.baseUrl, source.settings, source.schedule, nextRunAt],
      );
      const created = await this.findSource(Number(rows[0]?.id));
      if (!created) throw new Error('source vanished after insert');
      return created;
    } catch (error) {
      const pgError = error as { code?: string; constraint?: string };
      if (pgError.code === UNIQUE_VIOLATION && pgError.constraint === 'sources_name_key') {
        return 'name_taken';
      }
      throw error;
    }
  }

  /**
   * Turns a source on (with its next run time) or off (next_run_at = null).
   * Turning it on also resets consecutive_failures, so the circuit breaker starts again.
   * Both end the breaker's test runs: an admin's pause stays until an admin ends it.
   */
  async setActive(
    id: number,
    active: boolean,
    nextRunAt: Date | null,
  ): Promise<Source | undefined> {
    const { rowCount } = await this.db.query(
      `UPDATE sources
       SET active = $2, next_run_at = $3, breaker_retry_at = NULL, updated_at = now(),
           consecutive_failures = CASE WHEN $2 THEN 0 ELSE consecutive_failures END
       WHERE id = $1`,
      [id, active, nextRunAt],
    );
    return rowCount ? this.findSource(id) : undefined;
  }

  /** Runs of one source, newest first, starting after the cursor. */
  async listRuns(sourceId: number, limit: number, after?: RunCursor): Promise<CollectionRun[]> {
    const { rows } = await this.db.query<RunRow>(
      `SELECT id, started_at, finished_at, status, detail, found_count, new_count, error
       FROM collection_runs
       WHERE source_id = $1 AND ($2::timestamptz IS NULL OR (started_at, id) < ($2, $3))
       ORDER BY started_at DESC, id DESC
       LIMIT $4`,
      [sourceId, after?.startedAt ?? null, after?.id ?? null, limit],
    );
    return rows.map(toRun);
  }

  /** What the collector metrics need to know about every source after a restart. */
  async listSourceStates(): Promise<
    { name: string; active: boolean; lastSuccessAt: Date | null }[]
  > {
    const { rows } = await this.db.query<{
      name: string;
      active: boolean;
      last_success_at: Date | null;
    }>(
      `SELECT s.name, s.active,
              (SELECT max(r.finished_at) FROM collection_runs r
               WHERE r.source_id = s.id AND r.status = 'ok') AS last_success_at
       FROM sources s`,
    );
    return rows.map(({ last_success_at: lastSuccessAt, ...row }) => ({ ...row, lastSuccessAt }));
  }

  /** Clears running_since of runs that started before `before` (dead runs). Returns the names. */
  async releaseStaleRuns(before: Date): Promise<string[]> {
    const { rows } = await this.db.query<{ name: string }>(
      `UPDATE sources SET running_since = NULL, updated_at = now()
       WHERE running_since < $1 RETURNING name`,
      [before],
    );
    return rows.map((row) => row.name);
  }

  /** Active sources that are due but whose previous run is still going. */
  async findBusyDueSources(now: Date): Promise<{ id: number; name: string; schedule: string }[]> {
    const { rows } = await this.db.query<{ id: string; name: string; schedule: string }>(
      `SELECT id, name, schedule FROM sources
       WHERE active AND next_run_at <= $1 AND running_since IS NOT NULL`,
      [now],
    );
    return rows.map((row) => ({ id: Number(row.id), name: row.name, schedule: row.schedule }));
  }

  async setNextRunAt(id: number, nextRunAt: Date): Promise<void> {
    await this.db.query(
      'UPDATE sources SET next_run_at = $2, updated_at = now() WHERE id = $1 AND active',
      [id, nextRunAt],
    );
  }

  /**
   * Claims every due source that is not running by setting running_since in the same UPDATE:
   * active sources at next_run_at, sources paused by the breaker at breaker_retry_at. SKIP LOCKED keeps two ticks or two processes from claiming the same source.
   */
  async claimDueSources(now: Date): Promise<DueSource[]> {
    const { rows } = await this.db.query<{
      id: string;
      name: string;
      type: SourceType;
      base_url: string;
      config_json: Record<string, unknown>;
      schedule: string;
      last_success_at: Date | null;
      is_breaker_test: boolean;
    }>(
      `WITH due AS (
         SELECT id FROM sources
         WHERE running_since IS NULL
           AND ((active AND next_run_at <= $1) OR (NOT active AND breaker_retry_at <= $1))
         ORDER BY COALESCE(next_run_at, breaker_retry_at)
         FOR UPDATE SKIP LOCKED
       )
       UPDATE sources s SET running_since = $1, updated_at = now()
       FROM due WHERE s.id = due.id
       RETURNING s.id, s.name, s.type, s.base_url, s.config_json, s.schedule,
         NOT s.active AS is_breaker_test,
         (SELECT max(ok.finished_at) FROM collection_runs ok
           WHERE ok.source_id = s.id AND ok.status = 'ok') AS last_success_at`,
      [now],
    );
    return rows.map((row) => ({
      id: Number(row.id),
      name: row.name,
      type: row.type,
      baseUrl: row.base_url,
      settings: row.config_json,
      schedule: row.schedule,
      lastSuccessAt: row.last_success_at,
      isBreakerTest: row.is_breaker_test,
    }));
  }

  /** Lets a claimed source go without a run (for example when no plugin handles its type). */
  async releaseSource(id: number, nextRunAt: Date): Promise<void> {
    await this.db.query(
      `UPDATE sources
       SET running_since = NULL, updated_at = now(),
           next_run_at = CASE WHEN active THEN $2::timestamptz ELSE NULL END,
           breaker_retry_at = CASE WHEN breaker_retry_at IS NOT NULL THEN $2::timestamptz END
       WHERE id = $1`,
      [id, nextRunAt],
    );
  }

  /**
   * Records a finished run and releases the source, in the caller's transaction.
   * A good run sets consecutive_failures to 0. A failed one adds 1, and at maxFailures the
   * circuit breaker pauses the source (active = false, next_run_at = null) until breaker_retry_at.
   * A good test run turns the source on again; a failed one doubles the pause. A source that an
   * admin paused has no breaker_retry_at and stays paused whatever the run says.
   */
  async finishRun(
    tx: DbClient,
    run: NewRun,
    nextRunAt: Date,
    breaker: BreakerRules,
  ): Promise<SourceAfterRun | undefined> {
    await tx.query(
      `INSERT INTO collection_runs (source_id, started_at, finished_at, status, detail, retried,
         found_count, new_count, http_status, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        run.sourceId,
        run.startedAt,
        run.finishedAt,
        run.status,
        run.detail,
        run.retried,
        run.found,
        run.new,
        run.httpStatus,
        run.error,
      ],
    );
    // In SET, every column on the right is the value from before this UPDATE.
    const { rows } = await tx.query<{
      active: boolean;
      consecutive_failures: number;
      breaker_retry_at: Date | null;
    }>(
      `UPDATE sources SET
         running_since = NULL,
         consecutive_failures = CASE WHEN $2 THEN 0 ELSE consecutive_failures + 1 END,
         active = CASE WHEN $2 THEN active OR breaker_retry_at IS NOT NULL
                       ELSE active AND consecutive_failures + 1 < $4 END,
         next_run_at = CASE WHEN $2 AND (active OR breaker_retry_at IS NOT NULL)
                              OR active AND consecutive_failures + 1 < $4
                            THEN $3::timestamptz END,
         breaker_retry_at = CASE WHEN NOT $2 AND consecutive_failures + 1 >= $4
                                   AND (active OR breaker_retry_at IS NOT NULL)
           THEN $5::timestamptz + make_interval(secs => LEAST(
             $6::float8 * power(2, LEAST(consecutive_failures + 1 - $4, 20)), $7::float8) / 1000)
           END,
         updated_at = now()
       WHERE id = $1
       RETURNING active, consecutive_failures, breaker_retry_at`,
      [
        run.sourceId,
        run.status === 'ok',
        nextRunAt,
        breaker.maxFailures,
        run.finishedAt,
        breaker.pauseMs,
        breaker.maxPauseMs,
      ],
    );
    const row = rows[0];
    return row
      ? {
          active: row.active,
          consecutiveFailures: row.consecutive_failures,
          breakerRetryAt: row.breaker_retry_at,
        }
      : undefined;
  }

  /**
   * Deletes runs that started before `before`. The newest run and the newest good run of every
   * source stay, because last_run and last_success_at are read from them. Returns how many went.
   */
  async purgeRuns(before: Date): Promise<number> {
    const { rowCount } = await this.db.query(
      `DELETE FROM collection_runs r
       WHERE r.started_at < $1
         AND EXISTS (
           SELECT 1 FROM collection_runs n
           WHERE n.source_id = r.source_id AND (n.started_at, n.id) > (r.started_at, r.id))
         AND (r.status <> 'ok' OR EXISTS (
           SELECT 1 FROM collection_runs n
           WHERE n.source_id = r.source_id AND n.status = 'ok'
             AND (n.started_at, n.id) > (r.started_at, r.id)))`,
      [before],
    );
    return rowCount ?? 0;
  }

  /**
   * Deletes hashes of tenders not seen for retentionMs before the source's last good run. Counted
   * from that run, not from now: a source that was off for weeks must not publish everything again.
   */
  async purgeRowHashes(now: Date, retentionMs: number): Promise<number> {
    const { rowCount } = await this.db.query(
      `DELETE FROM source_row_hashes h
       USING (
         SELECT source_id, max(finished_at) AS last_ok_at FROM collection_runs
         WHERE status = 'ok' GROUP BY source_id
       ) ok
       WHERE h.source_id = ok.source_id
         AND h.last_seen_at < $1 -- implied by the next line; lets the index be used
         AND h.last_seen_at < ok.last_ok_at - make_interval(secs => $2::double precision / 1000)`,
      [new Date(now.getTime() - retentionMs), retentionMs],
    );
    return rowCount ?? 0;
  }

  /** Stored row hashes of these tenders of one source (change detection). */
  async findRowHashes(
    tx: DbClient,
    sourceId: number,
    externalIds: string[],
  ): Promise<Map<string, string>> {
    if (externalIds.length === 0) return new Map();
    const { rows } = await tx.query<{ external_id: string; row_hash: string }>(
      `SELECT external_id, row_hash FROM source_row_hashes
       WHERE source_id = $1 AND external_id = ANY($2::varchar[])`,
      [sourceId, externalIds],
    );
    return new Map(rows.map((row) => [row.external_id, row.row_hash]));
  }

  /** Stores the hash of every row seen in a run and moves last_seen_at. */
  async saveRowHashes(
    tx: DbClient,
    sourceId: number,
    hashes: { externalId: string; hash: string }[],
    seenAt: Date,
  ): Promise<void> {
    if (hashes.length === 0) return;
    await tx.query(
      `INSERT INTO source_row_hashes (source_id, external_id, row_hash, first_seen_at, last_seen_at)
       SELECT $1, h.external_id, h.row_hash, $4, $4
       FROM unnest($2::varchar[], $3::char(64)[]) AS h(external_id, row_hash)
       ON CONFLICT (source_id, external_id) DO UPDATE
       SET row_hash = EXCLUDED.row_hash, last_seen_at = EXCLUDED.last_seen_at`,
      [sourceId, hashes.map((h) => h.externalId), hashes.map((h) => h.hash), seenAt],
    );
  }
}

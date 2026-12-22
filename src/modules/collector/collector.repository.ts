import type { Db } from '../../database/db';
import type {
  CollectionRun,
  NewSource,
  ResponseStatus,
  RunCursor,
  RunStatus,
  Source,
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

/** sources and collection_runs. Only this file has collector SQL. */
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

  /** Turns a source on (with its next run time) or off (next_run_at = null). */
  async setActive(
    id: number,
    active: boolean,
    nextRunAt: Date | null,
  ): Promise<Source | undefined> {
    const { rowCount } = await this.db.query(
      `UPDATE sources SET active = $2, next_run_at = $3, updated_at = now() WHERE id = $1`,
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
}

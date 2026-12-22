import type { AppError } from '../../shared/utils/errors';
import { ConflictError, NotFoundError, ValidationError } from '../../shared/utils/errors';
import { logger } from '../../shared/utils/logger';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import type { CollectorRepository } from './collector.repository';
import { nextRunAt } from './collector.schedule';
import type { CreateSourceInput } from './collector.schemas';
import type { CollectionRun, RunCursor, Source } from './collector.types';

export type { CollectionRun, Source } from './collector.types';

export type CollectorServiceDeps = {
  repo: CollectorRepository;
  now?: () => Date;
};

export type RunsPage = { items: CollectionRun[]; nextCursor: string | null };

const CURSOR_MESSAGE = 'cursor is not valid. Start again without it.';

/** The cursor is opaque to clients: base64url of "<started_at ISO>|<id>". */
export function encodeRunCursor(run: CollectionRun): string {
  return Buffer.from(`${run.startedAt.toISOString()}|${run.id}`).toString('base64url');
}

export function decodeRunCursor(cursor: string): RunCursor | undefined {
  const [iso, id, extra] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (!iso || !id || extra !== undefined || !/^\d+$/.test(id)) return undefined;
  const startedAt = new Date(iso);
  if (Number.isNaN(startedAt.getTime())) return undefined;
  return { startedAt, id: Number(id) };
}

export class CollectorService {
  private readonly now: () => Date;

  constructor(private readonly deps: CollectorServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async listSources(): Promise<Result<Source[], AppError>> {
    return ok(await this.deps.repo.listSources());
  }

  /** A new source is active and first runs at its next scheduled time. */
  async createSource(input: CreateSourceInput): Promise<Result<Source, AppError>> {
    const created = await this.deps.repo.createSource(
      {
        name: input.name,
        type: input.type,
        baseUrl: input.base_url,
        settings: input.settings,
        schedule: input.schedule,
      },
      nextRunAt(input.schedule, this.now()),
    );
    if (created === 'name_taken') return err(new ConflictError('SOURCE_NAME_TAKEN'));
    logger.info('source created', { source: created.name, type: created.type });
    return ok(created);
  }

  /**
   * Pauses or resumes a source. Paused: next_run_at = null, so the scheduler skips it.
   * Resumed: the next scheduled time from now. Setting the same status again changes nothing.
   */
  async setSourceStatus(
    id: number,
    status: 'active' | 'paused',
  ): Promise<Result<Source, AppError>> {
    const source = await this.deps.repo.findSource(id);
    if (!source) return err(new NotFoundError());
    const active = status === 'active';
    if (source.active === active) return ok(source);

    const next = active ? nextRunAt(source.schedule, this.now()) : null;
    const updated = await this.deps.repo.setActive(id, active, next);
    if (!updated) return err(new NotFoundError());
    logger.info(active ? 'source resumed' : 'source paused', { source: updated.name });
    return ok(updated);
  }

  /** Runs of one source, newest first. An unknown source is NOT_FOUND. */
  async listRuns(
    sourceId: number,
    limit: number,
    cursor?: string,
  ): Promise<Result<RunsPage, AppError>> {
    let after: RunCursor | undefined;
    if (cursor !== undefined) {
      after = decodeRunCursor(cursor);
      if (!after) return err(new ValidationError([{ field: 'cursor', message: CURSOR_MESSAGE }]));
    }
    if (!(await this.deps.repo.findSource(sourceId))) return err(new NotFoundError());

    const runs = await this.deps.repo.listRuns(sourceId, limit + 1, after);
    const items = runs.slice(0, limit);
    const last = items[items.length - 1];
    const nextCursor = runs.length > limit && last ? encodeRunCursor(last) : null;
    return ok({ items, nextCursor });
  }
}

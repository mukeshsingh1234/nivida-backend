import { randomUUID } from 'node:crypto';

import { withTransaction } from '../../database/db';
import type { Db } from '../../database/db';
import { MAX_HOLD_MS } from '../../shared/http/site-limiter';
import type { Queue } from '../../shared/queue/queue';
import type { AppError } from '../../shared/utils/errors';
import { ConflictError, NotFoundError, ValidationError } from '../../shared/utils/errors';
import { logger } from '../../shared/utils/logger';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import { toIsoUtc } from '../../shared/utils/time';
import { rowHash } from './change-detection';
import type { CollectorMetrics } from './collector.metrics';
import type { CollectorRepository } from './collector.repository';
import { nextRunAt } from './collector.schedule';
import type { CreateSourceInput } from './collector.schemas';
import { RUN_STATUSES } from './collector.types';
import type {
  CollectionRun,
  DueSource,
  ResponseStatus,
  RunCursor,
  RunStatus,
  Source,
  SourceAfterRun,
} from './collector.types';
import type { CollectorPlugin, FetchResult } from './plugins/plugin';
import type { PluginRegistry } from './plugins/registry';

export type { CollectionRun, Source } from './collector.types';

/** Waits ms, or less if the signal aborts. Resolves true if the full time passed. */
export type Sleep = (ms: number, signal: AbortSignal) => Promise<boolean>;

export type CollectorServiceDeps = {
  db: Db;
  repo: CollectorRepository;
  queue: Queue;
  plugins: PluginRegistry;
  metrics: CollectorMetrics;
  now?: () => Date;
  /** Replaced in tests so the 2-minute retry wait takes no time. */
  sleep?: Sleep;
};

/** collector.md, Collection Runs and Retries. */
export const RETRY_DELAY_MS = 2 * 60_000;
export const DEAD_RUN_MS = 30 * 60_000;
export const MAX_CONSECUTIVE_FAILURES = 5;
/** The first pause of the circuit breaker; it doubles after every failed test run. */
export const BREAKER_PAUSE_MS = 60 * 60_000;
export const BREAKER_MAX_PAUSE_MS = 24 * 60 * 60_000;
/** Old runs and row hashes are deleted once a day (collector.md, Purging Old Rows). */
export const PURGE_INTERVAL_MS = 24 * 60 * 60_000;
export const RUN_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const HASH_RETENTION_MS = 30 * 24 * 60 * 60_000;
const MAX_ERROR_LENGTH = 500;

const defaultSleep: Sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

/** The run status for a classifier result (collector.md, Handling Bot Detection, Run status). */
export function toRunStatus(detail: ResponseStatus): RunStatus {
  switch (detail) {
    case 'ok':
      return 'ok';
    case 'layout_changed':
      return 'layout_changed';
    case 'blocked':
    case 'captcha':
    case 'js_required':
      return 'blocked';
    case 'rate_limited':
    case 'error':
      return 'failed';
  }
}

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
  private readonly sleep: Sleep;
  private readonly running = new Set<Promise<void>>();
  private readonly stopController = new AbortController();
  private lastPurgeAt: number | undefined;

  constructor(private readonly deps: CollectorServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? defaultSleep;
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
    this.startMetrics(created.name, true);
    logger.info('source created', { source: created.name, type: created.type });
    return ok(created);
  }

  /**
   * Pauses or resumes a source. Paused: next_run_at = null, so the scheduler skips it.
   * Resumed: the next scheduled time from now. Setting the same status again changes nothing,
   * except that pausing a source the breaker paused also ends its test runs.
   */
  async setSourceStatus(
    id: number,
    status: 'active' | 'paused',
  ): Promise<Result<Source, AppError>> {
    const source = await this.deps.repo.findSource(id);
    if (!source) return err(new NotFoundError());
    const active = status === 'active';
    if (active && source.active) return ok(source);

    const next = active ? nextRunAt(source.schedule, this.now()) : null;
    const updated = await this.deps.repo.setActive(id, active, next);
    if (!updated) return err(new NotFoundError());
    this.deps.metrics.sourcePaused.set({ source: updated.name }, active ? 0 : 1);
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

  /** Metrics are empty after a restart: fills in what the alert rules need. Call at start-up. */
  async initMetrics(): Promise<void> {
    for (const { name, active, lastSuccessAt } of await this.deps.repo.listSourceStates()) {
      this.startMetrics(name, active);
      if (lastSuccessAt) {
        this.deps.metrics.lastSuccess.set({ source: name }, lastSuccessAt.getTime() / 1000);
      }
    }
  }

  /** Counters start at 0: Prometheus does not see the first increase of one that starts at 1. */
  private startMetrics(source: string, active: boolean): void {
    const { runs, sourcePaused } = this.deps.metrics;
    for (const status of RUN_STATUSES) runs.inc({ source, status }, 0);
    sourcePaused.set({ source }, active ? 0 : 1);
  }

  /**
   * One scheduler tick: free dead runs, skip due sources that are still running, then claim
   * the due sources and start their runs. Runs go on in the background; see idle().
   * Once a day it also purges old rows.
   */
  async tick(): Promise<void> {
    if (this.stopController.signal.aborted) return;
    const now = this.now();

    for (const name of await this.deps.repo.releaseStaleRuns(
      new Date(now.getTime() - DEAD_RUN_MS),
    )) {
      logger.warn('dead collection run released', { source: name });
    }

    for (const busy of await this.deps.repo.findBusyDueSources(now)) {
      await this.deps.repo.setNextRunAt(busy.id, nextRunAt(busy.schedule, now));
      this.deps.metrics.runsSkipped.inc({ source: busy.name });
      logger.info('collection run skipped, previous run still going', { source: busy.name });
    }

    for (const source of await this.deps.repo.claimDueSources(now)) {
      const run = this.runSource(source)
        .catch((error: unknown) => {
          // running_since stays set; the dead-run rule frees the source after 30 minutes.
          logger.error('collection run crashed', { source: source.name, error });
        })
        .finally(() => this.running.delete(run));
      this.running.add(run);
    }

    await this.purgeIfDue(now);
  }

  /** The first tick after a start purges, then one a day. A failure waits for the next day. */
  private async purgeIfDue(now: Date): Promise<void> {
    if (this.lastPurgeAt !== undefined && now.getTime() - this.lastPurgeAt < PURGE_INTERVAL_MS) {
      return;
    }
    this.lastPurgeAt = now.getTime();
    try {
      const runs = await this.deps.repo.purgeRuns(new Date(now.getTime() - RUN_RETENTION_MS));
      const hashes = await this.deps.repo.purgeRowHashes(now, HASH_RETENTION_MS);
      logger.info('old collector rows purged', { runs, row_hashes: hashes });
    } catch (error) {
      logger.error('collector purge failed', { error });
    }
  }

  /** Resolves when every run started so far has finished. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  /** Starts no new runs, cuts a waiting retry short, and waits for running runs to finish. */
  async stop(): Promise<void> {
    this.stopController.abort();
    await this.idle();
  }

  /**
   * Runs one claimed source: fetch, one retry after 2 minutes for a temporary error (not for the
   * breaker's test run, which is a single try), then in one transaction record the run, release the source (or pause it after 5 failures in a row) and
   * publish one tender.collected per tender.
   */
  private async runSource(source: DueSource): Promise<void> {
    const startedAt = this.now();
    const plugin = this.deps.plugins.get(source.type);
    if (!plugin) {
      // A deploy without the plugin is not the portal's fault, so it is not counted as a failure.
      logger.warn('no collector plugin for source type, run skipped', {
        source: source.name,
        type: source.type,
      });
      await this.deps.repo.releaseSource(source.id, nextRunAt(source.schedule, startedAt));
      return;
    }

    let result = await this.fetchOnce(plugin, source);
    let retried = false;
    if (result.status === 'error' && !source.isBreakerTest) {
      if (await this.sleep(RETRY_DELAY_MS, this.stopController.signal)) {
        retried = true;
        result = await this.fetchOnce(plugin, source);
      }
    }

    const finishedAt = this.now();
    // A rate-limited site is left alone until its hold ends, then the normal schedule goes on.
    const holdMs =
      result.status === 'rate_limited' ? Math.min(result.retryAfterMs ?? 0, MAX_HOLD_MS) : 0;
    const nextRun = nextRunAt(source.schedule, new Date(finishedAt.getTime() + holdMs));
    const status = toRunStatus(result.status);
    const tenders = status === 'ok' ? result.tenders : [];
    const correlationId = randomUUID();
    const collectedAt = toIsoUtc(finishedAt);

    let newCount = 0;
    const finished = await withTransaction<SourceAfterRun | undefined, never>(
      this.deps.db,
      async (tx) => {
        // Change detection: only rows that are new or changed since the last run are published.
        const hashes = tenders.map((tender) => ({
          externalId: tender.externalId,
          hash: rowHash(tender),
        }));
        const stored = await this.deps.repo.findRowHashes(
          tx,
          source.id,
          hashes.map((h) => h.externalId),
        );
        const changed = tenders.filter(
          (_t, i) => stored.get(hashes[i]!.externalId) !== hashes[i]!.hash,
        );
        newCount = changed.length;
        const after = await this.deps.repo.finishRun(
          tx,
          {
            sourceId: source.id,
            startedAt,
            finishedAt,
            status,
            detail: result.status,
            retried,
            found: tenders.length,
            new: changed.length,
            httpStatus: result.httpStatus ?? null,
            error: result.error ? result.error.slice(0, MAX_ERROR_LENGTH) : null,
          },
          nextRun,
          {
            maxFailures: MAX_CONSECUTIVE_FAILURES,
            pauseMs: BREAKER_PAUSE_MS,
            maxPauseMs: BREAKER_MAX_PAUSE_MS,
          },
        );
        for (const tender of changed) {
          await this.deps.queue.publish(
            'tender.collected',
            {
              correlation_id: correlationId,
              source_id: source.id,
              external_id: tender.externalId,
              title: tender.title,
              organisation: tender.organisation,
              closing_at: tender.closingAt,
              detail_url: tender.detailUrl,
              document_urls: tender.documentUrls,
              collected_at: collectedAt,
            },
            tx,
          );
        }
        await this.deps.repo.saveRowHashes(tx, source.id, hashes, finishedAt);
        return ok(after);
      },
    );

    const labels = { source: source.name };
    const m = this.deps.metrics;
    m.runs.inc({ ...labels, status });
    m.runDuration.observe(labels, (finishedAt.getTime() - startedAt.getTime()) / 1000);
    m.tendersFound.inc(labels, tenders.length);
    if (status === 'ok') m.lastSuccess.set(labels, finishedAt.getTime() / 1000);

    const after = finished.isOk() ? finished.value : undefined;
    logger.info('collection run finished', {
      source: source.name,
      correlation_id: correlationId,
      status,
      detail: result.status,
      retried,
      found: tenders.length,
      new: newCount,
    });
    if (after && !after.active && status !== 'ok') {
      m.sourcePaused.set(labels, 1);
      if (after.breakerRetryAt) {
        logger.warn('source paused by the circuit breaker', {
          source: source.name,
          consecutive_failures: after.consecutiveFailures,
          next_test_at: after.breakerRetryAt,
        });
      }
    }
    if (after?.active && source.isBreakerTest) {
      m.sourcePaused.set(labels, 0);
      logger.info('source resumed by the circuit breaker', { source: source.name });
    }
  }

  /** A plugin that throws is treated as a temporary error, like a timeout. */
  private async fetchOnce(plugin: CollectorPlugin, source: DueSource): Promise<FetchResult> {
    try {
      return await plugin.fetch(
        {
          id: source.id,
          name: source.name,
          type: source.type,
          baseUrl: source.baseUrl,
          settings: source.settings,
        },
        source.lastSuccessAt,
      );
    } catch (error) {
      return {
        status: 'error',
        tenders: [],
        error: error instanceof Error ? error.message : 'plugin failed',
      };
    }
  }
}

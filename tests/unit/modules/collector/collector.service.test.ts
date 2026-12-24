import { Registry } from 'prom-client';

import type { Db, DbClient } from '../../../../src/database/db';
import { createCollectorMetrics } from '../../../../src/modules/collector/collector.metrics';
import type { CollectorRepository } from '../../../../src/modules/collector/collector.repository';
import {
  BREAKER_PAUSE_MS,
  CollectorService,
  decodeRunCursor,
  encodeRunCursor,
  MAX_CONSECUTIVE_FAILURES,
  PURGE_INTERVAL_MS,
  RETRY_DELAY_MS,
  toRunStatus,
} from '../../../../src/modules/collector/collector.service';
import type { Sleep } from '../../../../src/modules/collector/collector.service';
import type {
  BreakerRules,
  CollectionRun,
  DueSource,
  NewRun,
  NewSource,
  ResponseStatus,
  RunCursor,
  Source,
} from '../../../../src/modules/collector/collector.types';
import type {
  CollectorPlugin,
  FetchResult,
} from '../../../../src/modules/collector/plugins/plugin';
import { createPluginRegistry } from '../../../../src/modules/collector/plugins/registry';
import { FakeQueue } from '../../../helpers/fake-queue';
import { silenceLogger } from '../../../helpers/silence-logger';

silenceLogger();

/** In-memory sources and runs with the same rules as the SQL. */
class FakeRepo {
  sources: Source[] = [];
  runs = new Map<number, CollectionRun[]>();

  listSources() {
    return Promise.resolve([...this.sources]);
  }
  findSource(id: number) {
    const source = this.sources.find((s) => s.id === id);
    return Promise.resolve(source ? { ...source } : undefined);
  }
  createSource(input: NewSource, nextRunAt: Date) {
    if (this.sources.some((s) => s.name === input.name)) {
      return Promise.resolve('name_taken' as const);
    }
    const source: Source = {
      id: this.sources.length + 1,
      ...input,
      active: true,
      nextRunAt,
      lastSuccessAt: null,
      lastRun: null,
    };
    this.sources.push(source);
    return Promise.resolve({ ...source });
  }
  setActive(id: number, active: boolean, nextRunAt: Date | null) {
    const source = this.sources.find((s) => s.id === id);
    if (!source) return Promise.resolve(undefined);
    Object.assign(source, { active, nextRunAt });
    this.breakerRetryAt.delete(id);
    return Promise.resolve({ ...source });
  }
  finished: NewRun[] = [];
  rowHashes = new Map<string, string>();

  findRowHashes(_tx: DbClient, sourceId: number, externalIds: string[]) {
    const found = new Map<string, string>();
    for (const id of externalIds) {
      const hash = this.rowHashes.get(`${sourceId}:${id}`);
      if (hash) found.set(id, hash);
    }
    return Promise.resolve(found);
  }
  saveRowHashes(_tx: DbClient, sourceId: number, hashes: { externalId: string; hash: string }[]) {
    for (const h of hashes) this.rowHashes.set(`${sourceId}:${h.externalId}`, h.hash);
    return Promise.resolve();
  }
  purges: string[] = [];
  purgeError: Error | undefined;
  purgeRuns(before: Date) {
    this.purges.push(before.toISOString());
    return this.purgeError ? Promise.reject(this.purgeError) : Promise.resolve(1);
  }
  purgeRowHashes() {
    return Promise.resolve(1);
  }
  released: { id: number; nextRunAt: Date }[] = [];
  running = new Set<number>();
  failures = new Map<number, number>();

  listSourceStates() {
    return Promise.resolve(
      this.sources.map((s) => ({ name: s.name, active: s.active, lastSuccessAt: null })),
    );
  }
  releaseStaleRuns() {
    return Promise.resolve([] as string[]);
  }
  findBusyDueSources(now: Date) {
    return Promise.resolve(
      this.sources
        .filter((s) => s.active && s.nextRunAt && s.nextRunAt <= now && this.running.has(s.id))
        .map((s) => ({ id: s.id, name: s.name, schedule: s.schedule })),
    );
  }
  setNextRunAt(id: number, nextRunAt: Date) {
    const source = this.sources.find((s) => s.id === id);
    if (source) source.nextRunAt = nextRunAt;
    return Promise.resolve();
  }
  claimDueSources(now: Date): Promise<DueSource[]> {
    const due = this.sources.filter(
      (s) =>
        !this.running.has(s.id) &&
        (s.active
          ? s.nextRunAt && s.nextRunAt <= now
          : (this.breakerRetryAt.get(s.id) ?? Infinity) <= now),
    );
    for (const s of due) this.running.add(s.id);
    return Promise.resolve(
      due.map((s) => ({ ...s, lastSuccessAt: null, isBreakerTest: !s.active })),
    );
  }
  releaseSource(id: number, nextRunAt: Date) {
    this.running.delete(id);
    this.released.push({ id, nextRunAt });
    return Promise.resolve();
  }
  breakerRetryAt = new Map<number, Date>();
  finishRun(_tx: DbClient, run: NewRun, nextRunAt: Date, breaker: BreakerRules) {
    this.finished.push(run);
    this.running.delete(run.sourceId);
    const source = this.sources.find((s) => s.id === run.sourceId)!;
    const failures = run.status === 'ok' ? 0 : (this.failures.get(source.id) ?? 0) + 1;
    this.failures.set(source.id, failures);
    const inUse = source.active || this.breakerRetryAt.has(source.id);
    source.active = run.status === 'ok' ? inUse : source.active && failures < breaker.maxFailures;
    this.breakerRetryAt.delete(source.id);
    if (inUse && !source.active) {
      const pause = breaker.pauseMs * 2 ** (failures - breaker.maxFailures);
      this.breakerRetryAt.set(
        source.id,
        new Date(run.finishedAt.getTime() + Math.min(pause, breaker.maxPauseMs)),
      );
    }
    source.nextRunAt = source.active ? nextRunAt : null;
    return Promise.resolve({
      active: source.active,
      consecutiveFailures: failures,
      breakerRetryAt: this.breakerRetryAt.get(source.id) ?? null,
    });
  }
  listRuns(sourceId: number, limit: number, after?: RunCursor) {
    const runs = [...(this.runs.get(sourceId) ?? [])]
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime() || b.id - a.id)
      .filter(
        (r) =>
          !after ||
          r.startedAt < after.startedAt ||
          (r.startedAt.getTime() === after.startedAt.getTime() && r.id < after.id),
      );
    return Promise.resolve(runs.slice(0, limit));
  }
}

const NOW = new Date('2026-12-22T10:03:00Z');

/** Transactions do nothing in memory; the fake repo writes straight away. */
const fakeDb = {
  connect: () => Promise.resolve({ query: () => Promise.resolve({}), release: () => undefined }),
} as unknown as Db;

/** A plugin that answers the given results in turn (the last one repeats). */
class ScriptedPlugin implements CollectorPlugin {
  readonly type = 'website' as const;
  calls = 0;
  constructor(private readonly results: (FetchResult | Error)[]) {}
  fetch() {
    const result = this.results[Math.min(this.calls, this.results.length - 1)]!;
    this.calls += 1;
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  }
  health() {
    return Promise.resolve('ok' as const);
  }
}

const tender = (n: number) => ({
  externalId: `2026_UKPWD_${n}`,
  title: `Road work ${n}`,
  organisation: 'PWD Uttarakhand',
  closingAt: '30-Dec-2026 03:00 PM',
  detailUrl: `https://uktenders.gov.in/t/${n}`,
  documentUrls: [`https://uktenders.gov.in/t/${n}.pdf`],
});

function setup(plugins: CollectorPlugin[] = [], now = () => NOW) {
  const repo = new FakeRepo();
  const queue = new FakeQueue();
  const registry = new Registry();
  const sleeps: number[] = [];
  const sleep: Sleep = (ms, signal) => {
    sleeps.push(ms);
    return Promise.resolve(!signal.aborted);
  };
  const service = new CollectorService({
    db: fakeDb,
    repo: repo as unknown as CollectorRepository,
    queue,
    plugins: createPluginRegistry(plugins),
    metrics: createCollectorMetrics(registry),
    now,
    sleep,
  });
  const metric = (name: string) => registry.getSingleMetricAsString(name);
  return { repo, queue, service, sleeps, metric };
}

/** A due source in the fake repo. */
async function dueSource(service: CollectorService, repo: FakeRepo) {
  await service.createSource(input);
  repo.sources[0]!.nextRunAt = new Date(NOW.getTime() - 1000);
}

const input = {
  name: 'uktenders',
  type: 'website' as const,
  base_url: 'https://uktenders.gov.in',
  schedule: '*/10 * * * *',
  settings: { pages: 3 },
};

describe('CollectorService.createSource', () => {
  it('creates an active source that first runs at its next scheduled time (UTC)', async () => {
    const { service } = setup();
    const source = (await service.createSource(input))._unsafeUnwrap();
    expect(source).toMatchObject({
      name: 'uktenders',
      baseUrl: 'https://uktenders.gov.in',
      settings: { pages: 3 },
      active: true,
      nextRunAt: new Date('2026-12-22T10:10:00Z'),
    });
  });

  it('answers SOURCE_NAME_TAKEN for a duplicate name', async () => {
    const { service } = setup();
    await service.createSource(input);
    const error = (await service.createSource(input))._unsafeUnwrapErr();
    expect(error).toMatchObject({ code: 'SOURCE_NAME_TAKEN', status: 409 });
  });
});

describe('CollectorService.setSourceStatus', () => {
  it('pausing clears next_run_at; resuming sets the next scheduled time from now', async () => {
    const { service, repo } = setup();
    await service.createSource({ ...input, schedule: '0 */2 * * *' });

    const paused = (await service.setSourceStatus(1, 'paused'))._unsafeUnwrap();
    expect(paused).toMatchObject({ active: false, nextRunAt: null });

    const resumed = (await service.setSourceStatus(1, 'active'))._unsafeUnwrap();
    expect(resumed).toMatchObject({ active: true, nextRunAt: new Date('2026-12-22T12:00:00Z') });
    expect(repo.sources[0]?.nextRunAt).toEqual(new Date('2026-12-22T12:00:00Z'));
  });

  it('setting the same status again keeps next_run_at', async () => {
    const { service, repo } = setup();
    await service.createSource(input);
    repo.sources[0]!.nextRunAt = new Date('2026-12-22T10:20:00Z');
    const again = (await service.setSourceStatus(1, 'active'))._unsafeUnwrap();
    expect(again.nextRunAt).toEqual(new Date('2026-12-22T10:20:00Z'));
  });

  it('answers NOT_FOUND for an unknown source', async () => {
    const { service } = setup();
    expect((await service.setSourceStatus(9, 'paused'))._unsafeUnwrapErr().code).toBe('NOT_FOUND');
  });
});

describe('CollectorService.listRuns', () => {
  const run = (id: number, minute: number): CollectionRun => ({
    id,
    startedAt: new Date(`2026-12-22T09:${String(minute).padStart(2, '0')}:00Z`),
    finishedAt: new Date(`2026-12-22T09:${String(minute).padStart(2, '0')}:04Z`),
    status: 'ok',
    detail: 'ok',
    found: 10,
    new: 1,
    error: null,
  });

  it('pages newest first with next_cursor, and null on the last page', async () => {
    const { service, repo } = setup();
    await service.createSource(input);
    repo.runs.set(1, [run(1, 0), run(2, 10), run(3, 20), run(4, 30), run(5, 40)]);

    const first = (await service.listRuns(1, 2))._unsafeUnwrap();
    expect(first.items.map((r) => r.id)).toEqual([5, 4]);
    expect(first.nextCursor).not.toBeNull();

    const second = (await service.listRuns(1, 2, first.nextCursor!))._unsafeUnwrap();
    expect(second.items.map((r) => r.id)).toEqual([3, 2]);

    const last = (await service.listRuns(1, 2, second.nextCursor!))._unsafeUnwrap();
    expect(last).toEqual({ items: [run(1, 0)], nextCursor: null });
  });

  it('answers NOT_FOUND for an unknown source', async () => {
    const { service } = setup();
    expect((await service.listRuns(9, 20))._unsafeUnwrapErr().code).toBe('NOT_FOUND');
  });

  it.each([
    '%%%',
    Buffer.from('nope').toString('base64url'),
    Buffer.from('x|1').toString('base64url'),
  ])('answers 422 for a bad cursor %s', async (cursor) => {
    const { service } = setup();
    await service.createSource(input);
    const error = (await service.listRuns(1, 20, cursor))._unsafeUnwrapErr();
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.details?.[0]?.field).toBe('cursor');
  });

  it('cursor round-trips', () => {
    const r = run(42, 15);
    expect(decodeRunCursor(encodeRunCursor(r))).toEqual({ startedAt: r.startedAt, id: 42 });
  });
});

describe('toRunStatus', () => {
  it.each<[ResponseStatus, string]>([
    ['ok', 'ok'],
    ['layout_changed', 'layout_changed'],
    ['blocked', 'blocked'],
    ['captcha', 'blocked'],
    ['js_required', 'blocked'],
    ['rate_limited', 'failed'],
    ['error', 'failed'],
  ])('%s -> %s', (detail, status) => {
    expect(toRunStatus(detail)).toBe(status);
  });
});

describe('CollectorService.tick and runs', () => {
  it('runs a due source, records the run and publishes tender.collected in the transaction', async () => {
    const plugin = new ScriptedPlugin([{ status: 'ok', tenders: [tender(1), tender(2)] }]);
    const { service, repo, queue, metric } = setup([plugin]);
    await dueSource(service, repo);

    await service.tick();
    await service.idle();

    expect(repo.finished).toEqual([
      expect.objectContaining({ status: 'ok', detail: 'ok', retried: false, found: 2, new: 2 }),
    ]);
    expect(queue.published).toHaveLength(2);
    expect(queue.published[0]).toEqual({
      topic: 'tender.collected',
      inTransaction: true,
      payload: {
        correlation_id: expect.any(String),
        source_id: 1,
        external_id: '2026_UKPWD_1',
        title: 'Road work 1',
        organisation: 'PWD Uttarakhand',
        closing_at: '30-Dec-2026 03:00 PM',
        detail_url: 'https://uktenders.gov.in/t/1',
        document_urls: ['https://uktenders.gov.in/t/1.pdf'],
        collected_at: '2026-12-22T10:03:00Z',
      },
    });
    expect(repo.sources[0]?.nextRunAt).toEqual(new Date('2026-12-22T10:10:00Z'));
    expect(await metric('nivida_collector_runs_total')).toContain(
      'source="uktenders",status="ok"} 1',
    );
    expect(await metric('nivida_collector_tenders_found_total')).toContain('} 2');
  });

  it('publishes only new or changed rows on the next run (change detection)', async () => {
    const changedTwo = { ...tender(2), closingAt: '06-Jan-2027 03:00 PM' };
    const plugin = new ScriptedPlugin([
      { status: 'ok', tenders: [tender(1), tender(2)] },
      { status: 'ok', tenders: [tender(1), changedTwo, tender(3)] },
    ]);
    const { service, repo, queue } = setup([plugin]);
    await dueSource(service, repo);
    await service.tick();
    await service.idle();

    queue.published = [];
    repo.sources[0]!.nextRunAt = new Date(NOW.getTime() - 1000);
    await service.tick();
    await service.idle();

    expect(queue.published.map((j) => j.payload.external_id)).toEqual([
      '2026_UKPWD_2',
      '2026_UKPWD_3',
    ]);
    expect(repo.finished[1]).toMatchObject({ found: 3, new: 2 });
  });

  it('does not run a source that is not due', async () => {
    const plugin = new ScriptedPlugin([{ status: 'ok', tenders: [] }]);
    const { service } = setup([plugin]);
    await service.createSource(input);
    await service.tick();
    await service.idle();
    expect(plugin.calls).toBe(0);
  });

  it('retries a temporary error once after 2 minutes', async () => {
    const plugin = new ScriptedPlugin([
      { status: 'error', tenders: [], error: 'timeout' },
      { status: 'ok', tenders: [tender(1)] },
    ]);
    const { service, repo, sleeps } = setup([plugin]);
    await dueSource(service, repo);
    await service.tick();
    await service.idle();
    expect(sleeps).toEqual([RETRY_DELAY_MS]);
    expect(plugin.calls).toBe(2);
    expect(repo.finished[0]).toMatchObject({ status: 'ok', retried: true });
  });

  it('records a failed run after the one retry fails, and publishes nothing', async () => {
    const plugin = new ScriptedPlugin([new Error('ECONNRESET')]);
    const { service, repo, queue } = setup([plugin]);
    await dueSource(service, repo);
    await service.tick();
    await service.idle();
    expect(plugin.calls).toBe(2);
    expect(repo.finished[0]).toMatchObject({
      status: 'failed',
      detail: 'error',
      retried: true,
      error: 'ECONNRESET',
    });
    expect(queue.published).toEqual([]);
  });

  it.each<[ResponseStatus, string]>([
    ['blocked', 'blocked'],
    ['captcha', 'blocked'],
    ['layout_changed', 'layout_changed'],
    ['rate_limited', 'failed'],
  ])('does not retry %s; records status %s', async (detail, status) => {
    const plugin = new ScriptedPlugin([{ status: detail, tenders: [], httpStatus: 403 }]);
    const { service, repo, sleeps } = setup([plugin]);
    await dueSource(service, repo);
    await service.tick();
    await service.idle();
    expect(sleeps).toEqual([]);
    expect(repo.finished[0]).toMatchObject({ status, detail, retried: false, httpStatus: 403 });
  });

  it.each([
    ['one hour', 60 * 60_000, '2026-12-22T11:10:00Z'],
    ['days, cut to 24 hours', 7 * 24 * 60 * 60_000, '2026-12-23T10:10:00Z'],
  ])('a Retry-After of %s moves the next run past it', async (_name, retryAfterMs, next) => {
    const plugin = new ScriptedPlugin([{ status: 'rate_limited', tenders: [], retryAfterMs }]);
    const { service, repo } = setup([plugin]);
    await dueSource(service, repo);
    await service.tick();
    await service.idle();
    expect(repo.sources[0]?.nextRunAt).toEqual(new Date(next));
  });

  it('pauses the source after 5 failed runs in a row (circuit breaker)', async () => {
    const plugin = new ScriptedPlugin([{ status: 'blocked', tenders: [] }]);
    const { service, repo, metric } = setup([plugin]);
    await dueSource(service, repo);
    for (let run = 1; run <= MAX_CONSECUTIVE_FAILURES; run += 1) {
      repo.sources[0]!.nextRunAt = new Date(NOW.getTime() - 1000);
      await service.tick();
      await service.idle();
    }
    expect(repo.sources[0]).toMatchObject({ active: false, nextRunAt: null });
    expect(await metric('nivida_collector_source_paused')).toContain('source="uktenders"} 1');
  });

  describe('circuit breaker test run', () => {
    /** A source the breaker paused at NOW, and a clock to move on. */
    async function pausedByBreaker(results: FetchResult[]) {
      const clock = { now: NOW };
      const failed: FetchResult = { status: 'blocked', tenders: [] };
      const plugin = new ScriptedPlugin([
        ...Array.from({ length: MAX_CONSECUTIVE_FAILURES }, () => failed),
        ...results,
      ]);
      const all = setup([plugin], () => clock.now);
      await dueSource(all.service, all.repo);
      for (let run = 1; run <= MAX_CONSECUTIVE_FAILURES; run += 1) {
        all.repo.sources[0]!.nextRunAt = clock.now;
        await all.service.tick();
        await all.service.idle();
      }
      const tickAfter = async (ms: number) => {
        clock.now = new Date(clock.now.getTime() + ms);
        await all.service.tick();
        await all.service.idle();
      };
      return { ...all, plugin, tickAfter };
    }

    it('after the pause a good test run turns the source on again', async () => {
      const { repo, plugin, metric, tickAfter } = await pausedByBreaker([
        { status: 'ok', tenders: [tender(1)] },
      ]);
      await tickAfter(BREAKER_PAUSE_MS - 1);
      expect(plugin.calls).toBe(5);
      await tickAfter(1);
      expect(plugin.calls).toBe(6);
      expect(repo.sources[0]).toMatchObject({
        active: true,
        nextRunAt: new Date('2026-12-22T11:10:00Z'),
      });
      expect(await metric('nivida_collector_source_paused')).toContain('source="uktenders"} 0');
    });

    it('a failed test run is one try only and leaves the source paused', async () => {
      const { repo, plugin, sleeps, metric, tickAfter } = await pausedByBreaker([
        { status: 'error', tenders: [] },
      ]);
      await tickAfter(BREAKER_PAUSE_MS);
      expect(plugin.calls).toBe(6);
      expect(sleeps).toEqual([]);
      expect(repo.sources[0]?.active).toBe(false);
      expect(await metric('nivida_collector_source_paused')).toContain('source="uktenders"} 1');
    });

    it('an admin pause ends the test runs', async () => {
      const { service, plugin, tickAfter } = await pausedByBreaker([{ status: 'ok', tenders: [] }]);
      await service.setSourceStatus(1, 'paused');
      await tickAfter(BREAKER_PAUSE_MS);
      expect(plugin.calls).toBe(5);
    });
  });

  it('skips a due source whose previous run is still going and moves next_run_at', async () => {
    const { service, repo, metric } = setup([new ScriptedPlugin([{ status: 'ok', tenders: [] }])]);
    await dueSource(service, repo);
    repo.running.add(1);
    await service.tick();
    await service.idle();
    expect(repo.finished).toEqual([]);
    expect(repo.sources[0]?.nextRunAt).toEqual(new Date('2026-12-22T10:10:00Z'));
    expect(await metric('nivida_collector_runs_skipped_total')).toContain('source="uktenders"} 1');
  });

  it('releases a source with no plugin for its type without counting a failure', async () => {
    const { service, repo } = setup([]);
    await dueSource(service, repo);
    await service.tick();
    await service.idle();
    expect(repo.finished).toEqual([]);
    expect(repo.released).toEqual([{ id: 1, nextRunAt: new Date('2026-12-22T10:10:00Z') }]);
  });

  it('purges on the first tick and then once a day', async () => {
    let now = NOW;
    const { service, repo } = setup([], () => now);
    await service.tick();
    now = new Date(NOW.getTime() + PURGE_INTERVAL_MS - 1);
    await service.tick();
    expect(repo.purges).toEqual(['2026-11-22T10:03:00.000Z']);
    now = new Date(NOW.getTime() + PURGE_INTERVAL_MS);
    await service.tick();
    expect(repo.purges).toHaveLength(2);
  });

  it('a purge that fails does not fail the tick', async () => {
    const plugin = new ScriptedPlugin([{ status: 'ok', tenders: [] }]);
    const { service, repo } = setup([plugin]);
    repo.purgeError = new Error('db down');
    await dueSource(service, repo);
    await expect(service.tick()).resolves.toBeUndefined();
    await service.idle();
    expect(repo.finished).toHaveLength(1);
  });

  it('after stop() a tick starts no run', async () => {
    const plugin = new ScriptedPlugin([{ status: 'error', tenders: [] }]);
    const { service, repo } = setup([plugin]);
    await dueSource(service, repo);
    await service.stop();
    await service.tick();
    await service.idle();
    expect(plugin.calls).toBe(0);
  });

  it('starts the counters of a new source at 0, so the first failure counts as an increase', async () => {
    const { service, metric } = setup();
    await service.createSource(input);
    for (const status of ['ok', 'failed', 'blocked', 'layout_changed']) {
      expect(await metric('nivida_collector_runs_total')).toContain(
        `{source="uktenders",status="${status}"} 0`,
      );
    }
    expect(await metric('nivida_collector_source_paused')).toContain('source="uktenders"} 0');
  });

  it('admin pause and resume set nivida_collector_source_paused', async () => {
    const { service, metric } = setup();
    await service.createSource(input);
    await service.setSourceStatus(1, 'paused');
    expect(await metric('nivida_collector_source_paused')).toContain('source="uktenders"} 1');
    await service.setSourceStatus(1, 'active');
    expect(await metric('nivida_collector_source_paused')).toContain('source="uktenders"} 0');
  });
});

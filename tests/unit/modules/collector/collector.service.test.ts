import type { CollectorRepository } from '../../../../src/modules/collector/collector.repository';
import {
  CollectorService,
  decodeRunCursor,
  encodeRunCursor,
} from '../../../../src/modules/collector/collector.service';
import type {
  CollectionRun,
  NewSource,
  RunCursor,
  Source,
} from '../../../../src/modules/collector/collector.types';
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
    return Promise.resolve({ ...source });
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

function setup() {
  const repo = new FakeRepo();
  const service = new CollectorService({
    repo: repo as unknown as CollectorRepository,
    now: () => NOW,
  });
  return { repo, service };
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

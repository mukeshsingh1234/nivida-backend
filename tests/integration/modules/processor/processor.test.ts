import { join } from 'node:path';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

import { createDb, withTransaction } from '../../../../src/database/db';
import type { Db } from '../../../../src/database/db';
import { runMigrations } from '../../../../src/database/migrator';
import { createProcessorModule } from '../../../../src/modules/processor';
import type { TenderEvent, TenderStatus } from '../../../../src/modules/processor/tender-status';
import { LlmError } from '../../../../src/shared/ai/llm.client';
import type { LlmClient, LlmRequest } from '../../../../src/shared/ai/llm.client';
import { createMetrics } from '../../../../src/shared/metrics/metrics';
import { SiteLimiter } from '../../../../src/shared/http/site-limiter';
import { DbQueue } from '../../../../src/shared/queue/db-queue';
import { err, ok } from '../../../../src/shared/utils/result';
import { makePdf, makeTextPdf } from '../../../helpers/files';
import { startHttpServer } from '../../../helpers/http-server';
import { MemoryStore } from '../../../helpers/memory-store';
import { startPostgres } from '../../../helpers/postgres';
import { silenceLogger } from '../../../helpers/silence-logger';
import { waitFor } from '../../../helpers/wait-for';

silenceLogger();
// Loading pdf.js in the first worker can take seconds on a busy machine.
jest.setTimeout(30_000);

let container: StartedPostgreSqlContainer;
let db: Db;
/** Stands for the portal's file server: what each path answers, and what was asked for. */
let portal: Awaited<ReturnType<typeof startHttpServer>>;
let answers: Record<string, { status: number; body: Buffer | string }>;
let requested: string[];

beforeAll(async () => {
  portal = await startHttpServer((req, res) => {
    requested.push(req.url!);
    const answer = answers[req.url!] ?? { status: 404, body: '' };
    res.writeHead(answer.status).end(answer.body);
  });
  container = await startPostgres();
  db = createDb({ connectionString: container.getConnectionUri(), max: 10 });
  await runMigrations(db, join(__dirname, '../../../../src/database/migrations'));
}, 120_000);

afterAll(async () => {
  await portal?.close();
  await db?.end();
  await container?.stop();
});

beforeEach(async () => {
  requested = [];
  answers = Object.fromEntries(
    ['/1.pdf', '/2.pdf', '/3.pdf'].map((path) => [path, { status: 200, body: makePdf() }]),
  );
  await db.query('TRUNCATE sources, tenders, queue_jobs RESTART IDENTITY CASCADE');
  await db.query(
    `INSERT INTO sources (name, type, base_url, schedule)
     VALUES ('uktenders', 'website', 'https://uktenders.gov.in', '*/10 * * * *')`,
  );
});

function makeProcessor(llm?: LlmClient) {
  const metrics = createMetrics({ version: 't', commit: 't' });
  const queue = new DbQueue(db, metrics, { pollIntervalMs: 200, concurrency: 5 });
  const store = new MemoryStore();
  let clock = 0; // the limiter's gaps take no real time
  const siteLimiter = new SiteLimiter({
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
  });
  const { service } = createProcessorModule(db, {
    jwtSecret: 'integration-test-secret-at-least-32-chars',
    queue,
    registry: metrics.registry,
    store,
    siteLimiter,
    allowAddress: () => true,
    ...(llm ? { llm } : {}),
  });
  const collect = (jobPayload: ReturnType<typeof payload>, attempt = 1) =>
    service.handleCollected({ payload: jobPayload, attempt });
  const results = () => metrics.registry.getSingleMetricAsString('nivida_processor_tenders_total');
  return { queue, service, collect, store, siteLimiter, results, registry: metrics.registry };
}

const payload = (overrides: Record<string, unknown> = {}) => ({
  correlation_id: 'run-1',
  source_id: 1,
  external_id: '2026_UKPWD_1',
  title: 'Road work',
  organisation: 'PWD Uttarakhand',
  closing_at: '30-Dec-2026 03:00 PM',
  detail_url: 'https://uktenders.gov.in/t/1',
  document_urls: [`${portal.url}/1.pdf`, `${portal.url}/2.pdf`],
  collected_at: '2026-12-22T10:03:00Z',
  ...overrides,
});

async function tenderRows() {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT external_id, title, state, closing_at, status, current_version FROM tenders ORDER BY id`,
  );
  return rows;
}
const documentUrls = async () =>
  (await db.query<{ url: string }>('SELECT url FROM tender_documents ORDER BY id')).rows.map(
    (row) => row.url,
  );
const published = async () =>
  (
    await db.query<{ topic: string; payload: unknown }>(
      "SELECT topic, payload FROM queue_jobs WHERE topic <> 'tender.collected' ORDER BY id",
    )
  ).rows;
const lastSeen = async () =>
  (await db.query<{ last_seen_at: Date }>('SELECT last_seen_at FROM tender_sources')).rows[0]
    ?.last_seen_at;

describe('processor on PostgreSQL', () => {
  it('a job from the queue saves a new tender with its source, version, documents and history', async () => {
    const { queue, results } = makeProcessor();
    await queue.start();
    await queue.publish('tender.collected', payload());
    await waitFor(async () => (await tenderRows())[0]?.status === 'open');
    await queue.stop();

    expect(await tenderRows()).toEqual([
      {
        external_id: '2026_UKPWD_1',
        title: 'Road work',
        state: 'UK',
        closing_at: new Date('2026-12-30T09:30:00Z'),
        status: 'open',
        current_version: 1,
      },
    ]);
    expect(await documentUrls()).toEqual(payload().document_urls);
    const history = await db.query(
      'SELECT from_status, to_status, event FROM tender_status_history',
    );
    expect(history.rows).toEqual([
      { from_status: null, to_status: 'received', event: 'collected' },
      { from_status: 'received', to_status: 'open', event: 'pipeline_finished' },
    ]);
    expect(await published()).toEqual([
      {
        topic: 'tender.created',
        payload: { correlation_id: 'run-1', tender_id: 1, version_no: 1 },
      },
    ]);
    const source = await db.query('SELECT source_id, tender_id, url FROM tender_sources');
    expect(source.rows).toEqual([
      { source_id: '1', tender_id: '1', url: 'https://uktenders.gov.in/t/1' },
    ]);
    expect(await results()).toContain('result="new"} 1');
  });

  it('the same job twice, also at the same time, saves one tender', async () => {
    const { collect } = makeProcessor();
    const both = await Promise.all([collect(payload()), collect(payload())]);
    expect(both.every((result) => result.isOk())).toBe(true);
    expect(await tenderRows()).toHaveLength(1);
    expect(await documentUrls()).toHaveLength(2);
  });

  it('a change before the pipeline has finished updates the tender; an older job does not', async () => {
    const { collect, siteLimiter } = makeProcessor();
    siteLimiter.rateLimited(portal.url, 60 * 60_000); // documents cannot be downloaded yet
    await collect(payload());
    const newer = payload({
      closing_at: '06-Jan-2027 03:00 PM',
      document_urls: [`${portal.url}/2.pdf`, `${portal.url}/3.pdf`],
      collected_at: '2026-12-23T10:03:00Z',
    });
    await collect(newer);
    expect((await collect(payload())).isOk()).toBe(true);

    expect(await tenderRows()).toMatchObject([
      { closing_at: new Date('2027-01-06T09:30:00Z'), status: 'received', current_version: 1 },
    ]);
    expect(await documentUrls()).toEqual(newer.document_urls);
    expect(await lastSeen()).toEqual(new Date('2026-12-23T10:03:00Z'));
  });

  it('a change of an open tender makes a new version and tells the matcher', async () => {
    const { collect, results, service } = makeProcessor();
    await collect(payload());
    await collect(payload({ collected_at: '2026-12-23T10:03:00Z' }));
    expect(await tenderRows()).toMatchObject([{ status: 'open', current_version: 1 }]);

    const changed = payload({
      closing_at: '06-Jan-2027 03:00 PM',
      document_urls: [...payload().document_urls, `${portal.url}/3.pdf`],
      collected_at: '2026-12-24T10:03:00Z',
    });
    expect((await collect(changed)).isOk()).toBe(true);
    expect((await collect(changed)).isOk()).toBe(true); // the same job again changes nothing

    expect(await tenderRows()).toMatchObject([
      { closing_at: new Date('2027-01-06T09:30:00Z'), status: 'open', current_version: 2 },
    ]);
    expect(await published()).toMatchObject([
      { topic: 'tender.created', payload: { version_no: 1 } },
      { topic: 'tender.amended', payload: { version_no: 2 } },
    ]);
    expect(await results()).toContain('result="amended"} 1');
    const detail = (await service.getTender(1))._unsafeUnwrap();
    expect(detail.documents).toHaveLength(3);
    expect(detail.amendments).toMatchObject([
      { changes: [{ text: 'closing date moved to 6 Jan 2027' }, { text: '1 new document' }] },
    ]);
  });

  it('closes an expired tender; a later closing date opens it again', async () => {
    const { collect, service } = makeProcessor();
    await collect(payload({ closing_at: '01-Jan-2020 03:00 PM' }));
    expect(await service.closeExpired()).toBe(1);
    expect(await service.closeExpired()).toBe(0);
    expect(await tenderRows()).toMatchObject([{ status: 'closed' }]);

    const next = { closing_at: '01-Jan-2099 03:00 PM', collected_at: '2026-12-24T10:03:00Z' };
    await collect(payload(next));
    expect(await tenderRows()).toMatchObject([{ status: 'open', current_version: 2 }]);
  });

  it('finishes tenders that were left waiting', async () => {
    const { collect, service } = makeProcessor();
    await collect(payload());
    await db.query("UPDATE tenders SET status = 'received', updated_at = now() - interval '1 day'");
    await service.finishWaiting();
    expect(await tenderRows()).toMatchObject([{ status: 'open' }]);
  });

  it.each([
    ['a payload that is not valid', { title: '' }, /not valid: title/],
    ['an unknown source', { source_id: 99 }, /source 99 does not exist/],
  ])('%s is rejected for good', async (_name, overrides, message) => {
    const { collect, results } = makeProcessor();
    const result = await collect(payload(overrides));
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: 'permanent' });
    expect(result._unsafeUnwrapErr().message).toMatch(message);
    expect(await tenderRows()).toEqual([]);
    expect(await results()).toContain('result="rejected"} 1');
  });

  it('the same title on two sources stays two tenders', async () => {
    await db.query(
      `INSERT INTO sources (name, type, base_url, schedule)
       VALUES ('cppp', 'website', 'https://eprocure.gov.in', '*/10 * * * *')`,
    );
    const { collect } = makeProcessor();
    await collect(payload());
    await collect(payload({ source_id: 2 }));
    const { rows } = await db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM tenders GROUP BY fingerprint',
    );
    expect(rows).toEqual([{ n: 2 }]);
  });

  it('changeStatus saves an allowed move with its history and refuses others', async () => {
    const { service, collect } = makeProcessor();
    await collect(payload());
    await db.query("UPDATE tenders SET status = 'received'");
    await db.query("DELETE FROM tender_status_history WHERE event = 'pipeline_finished'");
    const change = (status: TenderStatus, event: TenderEvent) =>
      withTransaction(db, (tx) => service.changeStatus(tx, { id: 1, status }, event));

    expect((await change('received', 'pipeline_finished'))._unsafeUnwrap()).toBe('open');
    expect((await change('open', 'award_found')).isErr()).toBe(true);
    // The caller read an old status: the move is allowed from there, but the row has moved on.
    expect((await change('received', 'pipeline_failed')).isErr()).toBe(true);

    expect(await tenderRows()).toMatchObject([{ status: 'open' }]);
    const { rows } = await db.query('SELECT event FROM tender_status_history ORDER BY id');
    expect(rows).toEqual([{ event: 'collected' }, { event: 'pipeline_finished' }]);
  });

  describe('documents', () => {
    async function documents() {
      const { rows } = await db.query<Record<string, unknown>>(
        `SELECT protection_status, storage_path, sha256, size_bytes::int AS size_bytes
         FROM tender_documents ORDER BY id`,
      );
      return rows;
    }
    const nothing = { storage_path: null, sha256: null, size_bytes: null };

    it('stores readable and protected files, once per content, and marks a login page', async () => {
      answers['/2.pdf'] = { status: 200, body: makePdf('secret') };
      answers['/login'] = { status: 200, body: '<html><input type="password"></html>' };
      const { collect, store } = makeProcessor();
      const urls = ['/1.pdf', '/2.pdf', '/3.pdf', '/login', '/gone'].map((p) => portal.url + p);
      expect((await collect(payload({ document_urls: urls }))).isOk()).toBe(true);

      const rows = await documents();
      expect(rows.map((row) => row.protection_status)).toEqual([
        'readable',
        'protected',
        'readable',
        'login_required',
        'failed',
      ]);
      expect(rows[0]).toEqual(rows[2]); // the same file under two links
      expect(rows[0]!.storage_path).toBe(`documents/${rows[0]!.sha256 as string}`);
      expect(rows[0]!.size_bytes).toBe(makePdf().length);
      expect(rows[3]).toMatchObject(nothing);
      expect(rows[4]).toMatchObject(nothing);
      expect(store.objects.size).toBe(2);
      expect(await store.get(rows[0]!.storage_path as string)).toEqual(makePdf());
    });

    it('a retry downloads only what is missing; the last attempt gives up on the file', async () => {
      answers['/2.pdf'] = { status: 503, body: '' };
      const { collect } = makeProcessor();
      const first = await collect(payload());
      expect(first._unsafeUnwrapErr()).toMatchObject({ kind: 'retryable' });
      expect(first._unsafeUnwrapErr().message).toBe('1 documents are missing: HTTP 503');
      expect(requested).toEqual(['/1.pdf', '/2.pdf']);
      expect(await documents()).toMatchObject([
        { protection_status: 'readable' },
        { protection_status: null },
      ]);

      expect((await collect(payload(), 5)).isOk()).toBe(true);
      expect(requested).toEqual(['/1.pdf', '/2.pdf', '/2.pdf']);
      expect(await documents()).toMatchObject([
        { protection_status: 'readable' },
        { protection_status: 'failed', ...nothing },
      ]);
    });

    it('saves the text of readable documents once', async () => {
      answers['/1.pdf'] = { status: 200, body: makeTextPdf(['Notice inviting tender', '']) };
      answers['/2.pdf'] = { status: 200, body: makePdf('secret') };
      const { collect, store } = makeProcessor();
      expect((await collect(payload())).isOk()).toBe(true);
      const texts = async () =>
        (
          await db.query<{ extracted_text: string | null }>(
            'SELECT extracted_text FROM tender_documents ORDER BY id',
          )
        ).rows;
      const expected = [{ extracted_text: 'Notice inviting tender\f' }, { extracted_text: null }];
      expect(await texts()).toEqual(expected);

      store.get = () => Promise.reject(new Error('not read again'));
      expect((await collect(payload())).isOk()).toBe(true);
      expect(await texts()).toEqual(expected);
    });

    it('a failed read from storage is retried without a new download', async () => {
      const { collect, store } = makeProcessor();
      const get = store.get.bind(store);
      store.get = () => Promise.reject(new Error('storage is down'));
      await expect(collect(payload())).rejects.toThrow('storage is down');
      store.get = get;
      expect((await collect(payload(), 2)).isOk()).toBe(true);
      expect(requested).toEqual(['/1.pdf', '/2.pdf']);
    });

    it('a portal on hold is not asked, and its files are never marked failed', async () => {
      const { collect, siteLimiter } = makeProcessor();
      siteLimiter.rateLimited(portal.url, 60 * 60_000);
      const result = await collect(payload(), 5);
      expect(result._unsafeUnwrapErr()).toMatchObject({ kind: 'retryable' });
      expect(requested).toEqual([]);
      expect(await documents()).toMatchObject([
        { protection_status: null },
        { protection_status: null },
      ]);
    });

    it('a storage failure is retried and marks nothing', async () => {
      const { collect, store } = makeProcessor();
      store.put = () => Promise.reject(new Error('storage is down'));
      await expect(collect(payload(), 5)).rejects.toThrow('storage is down');
      expect(await documents()).toMatchObject([
        { protection_status: null },
        { protection_status: null },
      ]);
    });
  });

  describe('AI', () => {
    /** Answers with json, and keeps the requests. */
    function fakeLlm(json: unknown) {
      const requests: LlmRequest[] = [];
      const llm: LlmClient = {
        completeJson: (request) => {
          requests.push(request);
          return Promise.resolve(
            ok({
              json,
              model: 'fake-1',
              usage: { inputTokens: 100, outputTokens: 20, costInr: 0.25 },
            }),
          );
        },
      };
      return { llm, requests };
    }
    const answer = {
      summary: 'Road work near Kalsi.',
      locations: [{ state: 'Uttar Pradesh', district: 'Dehradun' }],
      fields: [
        ['money.estimated_value_inr', '2450000.50'],
        ['money.emd_inr', '49000'],
        ['dates.bid_submission_end', '2027-01-15T15:00:00+05:30'],
      ].map(([field, value]) => ({ field, value, confidence: 0.9, page: 1 })),
    };
    const aiRows = async () =>
      (await db.query('SELECT summary, schema_version, model FROM tender_ai')).rows as unknown[];
    const listing = async () =>
      (
        await db.query<Record<string, unknown>>(
          'SELECT state, district, value_inr, emd_inr, closing_at, status FROM tenders',
        )
      ).rows;

    it('saves the answer once and fills only the empty columns', async () => {
      answers['/1.pdf'] = { status: 200, body: makeTextPdf(['Notice inviting tender']) };
      answers['/2.pdf'] = { status: 200, body: makePdf('secret') };
      const { llm, requests } = fakeLlm(answer);
      const { collect } = makeProcessor(llm);
      expect((await collect(payload())).isOk()).toBe(true);
      expect((await collect(payload())).isOk()).toBe(true);

      expect(requests).toHaveLength(1);
      expect(requests[0]!.prompt).toContain('Notice inviting tender');
      expect(requests[0]!.prompt).toContain('documents are locked');
      expect(await aiRows()).toEqual([
        { summary: 'Road work near Kalsi.', schema_version: 2, model: 'fake-1' },
      ]);
      expect(await listing()).toEqual([
        {
          state: 'UK',
          district: 'Dehradun',
          value_inr: '2450000.50',
          emd_inr: '49000.00',
          closing_at: new Date('2026-12-30T09:30:00Z'),
          status: 'open',
        },
      ]);
    });

    it('a closing date from the AI is no change of the tender; a new title is read again', async () => {
      const { llm, requests } = fakeLlm(answer);
      const { collect } = makeProcessor(llm);
      const undated = { closing_at: null, document_urls: [] };
      await collect(payload(undated));
      await collect(payload({ ...undated, collected_at: '2026-12-23T10:03:00Z' }));
      expect(requests).toHaveLength(1);
      expect(await listing()).toMatchObject([{ closing_at: new Date('2027-01-15T09:30:00Z') }]);

      const renamed = { ...undated, title: 'Bridge', collected_at: '2026-12-24T10:03:00Z' };
      await collect(payload(renamed));
      expect(requests).toHaveLength(2);
      expect(await aiRows()).toHaveLength(1);
    });

    it.each([
      ['timeout', 1, 'received'], // tried again by the queue
      ['timeout', 5, 'open'], // last attempt: published with the listing only
      ['refused', 1, 'open'],
    ] as const)('%s in attempt %d leaves the tender %s', async (reason, attempt, status) => {
      const usage = { inputTokens: 5, outputTokens: 1, costInr: 0.1 };
      const failure = new LlmError(reason, 'no answer', { usage });
      const { collect, registry } = makeProcessor({
        completeJson: () => Promise.resolve(err(failure)),
      });
      const result = await collect(payload({ document_urls: [] }), attempt);
      expect(result.isErr()).toBe(status === 'received');
      expect(await listing()).toMatchObject([{ status }]);
      expect(await aiRows()).toEqual([]);
      // Tokens of a failed call are paid for too.
      const text = await registry.metrics();
      expect(text).toContain('nivida_ai_cost_rupees_total 0.1');
      expect(text).toContain(`nivida_ai_extraction_failures_total{reason="${reason}"} 1`);
    });
  });
});

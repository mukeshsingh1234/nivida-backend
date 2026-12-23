import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import nock from 'nock';

import type { PluginSource } from '../../../../../src/modules/collector/plugins/plugin';
import { SiteLimiter } from '../../../../../src/modules/collector/plugins/site-limiter';
import { createWebsitePlugin } from '../../../../../src/modules/collector/plugins/website';

const FIXTURES = join(__dirname, '../../../../fixtures/collector/synthetic');
const page = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');
const BASE = 'https://portal.example.in';

const settings = {
  list_path: '/list',
  table_selector: 'table#activeTenders',
  row_selector: 'tr',
  fields: {
    external_id: 'span.ref',
    title: 'a.title',
    organisation: 'td.org',
    closing_at: 'td.closing',
    detail_url: 'a.title@href',
    document_urls: 'a.doc@href',
  },
  next_page_selector: 'a#linkNext@href',
  pages: 3,
};

const source = (overrides: Record<string, unknown> = {}): PluginSource => ({
  id: 1,
  name: 'example',
  type: 'website',
  baseUrl: BASE,
  settings: { ...settings, ...overrides },
});

const pauses: number[] = [];
const newPlugin = () => {
  let clock = 1_000_000;
  const limiter = new SiteLimiter({
    now: () => clock,
    sleep: (ms) => {
      pauses.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    random: () => 0,
  });
  const now = () => new Date('2026-12-22T10:00:00Z');
  return { limiter, plugin: createWebsitePlugin({ timeoutMs: 2000, limiter, now }) };
};
let { limiter, plugin } = newPlugin();
beforeEach(() => {
  ({ limiter, plugin } = newPlugin());
});

beforeAll(() => nock.disableNetConnect());
afterEach(() => {
  nock.cleanAll();
  pauses.length = 0;
});
// nock patches Node's http and net modules for the whole Jest worker. Undo it, or later test
// files in the same worker (npm run test:coverage) lose their database connections (EPIPE).
afterAll(() => {
  nock.enableNetConnect();
  nock.restore();
});

describe('website plugin', () => {
  it('reads rows from every page, follows next links, keeps cookies and skips duplicates', async () => {
    nock(BASE)
      .get('/list')
      .matchHeader('accept-language', /en-IN/)
      .matchHeader('user-agent', /Mozilla\/5\.0/)
      .reply(200, page('list-page-1.html'), { 'Set-Cookie': 'JSESSIONID=abc123; Path=/' });
    nock(BASE)
      .get('/list')
      .query({ page: '2' })
      .matchHeader('cookie', 'JSESSIONID=abc123')
      .matchHeader('referer', `${BASE}/list`)
      .reply(200, page('list-page-2.html'));

    const result = await plugin.fetch(source(), null);

    expect(result.status).toBe('ok');
    expect(result.httpStatus).toBe(200);
    expect(result.tenders).toEqual([
      {
        externalId: '2026_PWD_101_1',
        title: 'Construction of rural road at Block A',
        organisation: 'Public Works Department',
        closingAt: '30-Dec-2026 03:00 PM',
        detailUrl: `${BASE}/tender/101`,
        documentUrls: [`${BASE}/docs/101-nit.pdf`, 'https://files.example.in/101-boq.xls'],
      },
      {
        externalId: '2026_JAL_102_1',
        title: 'Supply of water pipes',
        organisation: 'Jal Sansthan',
        closingAt: '05-Jan-2027 11:00 AM',
        detailUrl: `${BASE}/tender/102`,
        documentUrls: [],
      },
      expect.objectContaining({ externalId: '2026_EDU_103_1', title: 'Repair of school building' }),
    ]);
    expect(pauses).toEqual([2000]);
    expect(nock.isDone()).toBe(true);
  });

  it('stops at the pages limit', async () => {
    nock(BASE).get('/list').reply(200, page('list-page-1.html'));
    const result = await plugin.fetch(source({ pages: 1 }), null);
    expect(result.tenders.map((t) => t.externalId)).toEqual(['2026_PWD_101_1', '2026_JAL_102_1']);
  });

  it.each([
    [403, 'Forbidden', 'blocked'],
    [503, 'down', 'error'],
    [200, '<html><body><p>Welcome to the portal</p></body></html>', 'layout_changed'],
    [200, '<form><input name="CaptchaText"></form>', 'captcha'],
    [200, '<p>Checking your browser before accessing</p>', 'js_required'],
  ])('HTTP %i -> %s', async (status, body, expected) => {
    nock(BASE).get('/list').reply(status, body);
    const result = await plugin.fetch(source(), null);
    expect(result).toMatchObject({ status: expected, tenders: [], httpStatus: status });
  });

  it('rate_limited carries Retry-After', async () => {
    nock(BASE).get('/list').reply(429, '', { 'Retry-After': '90' });
    const result = await plugin.fetch(source(), null);
    expect(result).toMatchObject({ status: 'rate_limited', retryAfterMs: 90_000 });
  });

  it('a rate limit holds the site: the next run sends no request while the hold is long', async () => {
    nock(BASE).get('/list').reply(429, '', { 'Retry-After': '3600' });
    await plugin.fetch(source(), null);

    const other = await plugin.fetch({ ...source(), id: 2, name: 'same portal' }, null);
    expect(other).toMatchObject({ status: 'rate_limited', tenders: [], retryAfterMs: 3_600_000 });
    expect(other.error).toBe('page 1: site is on hold after a rate limit, no request sent');
  });

  it('two sources on one portal share its rate', async () => {
    nock(BASE).get('/list').twice().reply(200, page('list-page-1.html'));
    await Promise.all([
      plugin.fetch(source({ pages: 1 }), null),
      plugin.fetch({ ...source({ pages: 1 }), id: 2 }, null),
    ]);
    expect(pauses).toEqual([2000]);
  });

  it('a stopped limiter ends the run without a request', async () => {
    limiter.stop();
    expect(await plugin.fetch(source(), null)).toMatchObject({
      status: 'error',
      error: 'page 1: stopped by shutdown',
    });
  });

  it('a failing later page fails the whole run and publishes nothing', async () => {
    nock(BASE).get('/list').reply(200, page('list-page-1.html'));
    nock(BASE).get('/list').query({ page: '2' }).reply(403, 'Forbidden');
    const result = await plugin.fetch(source(), null);
    expect(result).toMatchObject({
      status: 'blocked',
      tenders: [],
      error: 'page 2: blocked (HTTP 403)',
    });
  });

  it('a connection error is error, so the scheduler retries once', async () => {
    nock(BASE).get('/list').replyWithError({ code: 'ECONNRESET', message: 'socket hang up' });
    const result = await plugin.fetch(source(), null);
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/^page 1: /);
  });

  it('settings that are not valid are layout_changed and make no request', async () => {
    const result = await plugin.fetch(source({ table_selector: undefined }), null);
    expect(result.status).toBe('layout_changed');
    expect(result.error).toMatch(/settings are not valid: table_selector/);
  });

  it('health: ok, blocked or down', async () => {
    nock(BASE).get('/list').reply(200, page('list-page-1.html'));
    expect(await plugin.health(source())).toBe('ok');
    nock(BASE).get('/list').reply(403, '');
    expect(await plugin.health(source())).toBe('blocked');
    nock(BASE).get('/list').reply(200, '<p>nothing</p>');
    expect(await plugin.health(source())).toBe('down');
  });
});

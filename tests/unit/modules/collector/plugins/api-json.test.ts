import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import nock from 'nock';

import { createApiJsonPlugin } from '../../../../../src/modules/collector/plugins/api-json';
import type { PluginSource } from '../../../../../src/modules/collector/plugins/plugin';
import { SiteLimiter } from '../../../../../src/modules/collector/plugins/site-limiter';

const GEM = join(__dirname, '../../../../fixtures/collector/portals/gem');
const read = (name: string) => readFileSync(join(GEM, name), 'utf8');
const BASE = 'https://api.example.in';

/** Waits take no time; every test gets a fresh limiter. */
const newPlugin = () => {
  let clock = 0;
  const limiter = new SiteLimiter({
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
  });
  return createApiJsonPlugin({ timeoutMs: 2000, limiter });
};

const settings = {
  endpoint: '/tenders',
  params: { p: '{{page}}', status: 'open' },
  items_path: 'data',
  fields: {
    external_id: 'id',
    title: 'name',
    organisation: 'org',
    detail_url: '/t/{{id}}',
    document_urls: ['/t/{{id}}/{{file}}'],
  },
};
const source = (overrides: Record<string, unknown> = {}, baseUrl = BASE): PluginSource => ({
  id: 1,
  name: 'example',
  type: 'api_json',
  baseUrl,
  settings: { ...settings, ...overrides },
});

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());
// See website.test.ts: without this, later test files in the same worker lose their connections.
afterAll(() => {
  nock.enableNetConnect();
  nock.restore();
});

describe('api_json plugin on a real GeM answer', () => {
  const GEM_URL = 'https://bidplus.gem.gov.in';
  const gem = () =>
    source({ ...(JSON.parse(read('settings.json')) as object), pages: 1, params: gemParams() });
  const gemParams = () =>
    (JSON.parse(read('settings.json')) as { params: Record<string, string> }).params;

  it('opens the session page, sends its token and cookie, and reads all 10 bids', async () => {
    nock(GEM_URL)
      .get('/all-bids')
      .reply(200, "<script>data: {'csrf_bd_gem_nk': 'made-up-token'}</script>", {
        'Set-Cookie': 'csrf_gem_cookie=c1; Path=/',
      });
    nock(GEM_URL)
      .post('/all-bids-data', (body: Record<string, string>) => {
        const payload = JSON.parse(body.payload ?? '') as { page: number };
        return body.csrf_bd_gem_nk === 'made-up-token' && payload.page === 1;
      })
      .matchHeader('cookie', 'csrf_gem_cookie=c1')
      .matchHeader('user-agent', 'tender-collector/1.0')
      .matchHeader('referer', `${GEM_URL}/all-bids`)
      .reply(200, read('all-bids-data.json'), { 'Content-Type': 'text/html' });

    const result = await newPlugin().fetch({ ...gem(), baseUrl: GEM_URL }, null);

    expect(result.status).toBe('ok');
    expect(result.tenders).toHaveLength(10);
    expect(result.tenders[1]).toEqual({
      externalId: 'GEM/2026/R/794438',
      title:
        'SUPPLY, DEPLOYMENT, IMPLEMENTATION AND SUPPORT OF CITS DIGITAL EDUCATIONAL CONTENT WITH LMS',
      organisation: 'Vocational Education and Skill Development Department Uttar Pradesh',
      closingAt: '2026-12-25T11:00:00', // IST on the portal, although the API says "Z"
      detailUrl: null,
      documentUrls: [`${GEM_URL}/showradocumentPdf/10345401`],
    });
    expect(result.tenders[0]?.organisation).toBe(
      'Ministry of Defence, Department of Military Affairs',
    );
    expect(result.tenders.every((t) => t.title && t.organisation && t.documentUrls[0])).toBe(true);
    expect(nock.isDone()).toBe(true);
  });

  it('a session page without the token is layout_changed and the API is not called', async () => {
    nock(GEM_URL).get('/all-bids').reply(200, '<p>New design</p>');
    const result = await newPlugin().fetch({ ...gem(), baseUrl: GEM_URL }, null);
    expect(result).toMatchObject({
      status: 'layout_changed',
      error: 'session page: layout_changed (HTTP 200)',
    });
  });
});

describe('api_json plugin', () => {
  const item = (id: number) => ({ id, name: ` Road  ${id} `, org: 'PWD', file: 'a b.pdf' });

  it('reads pages with GET until an empty one, fills links and skips duplicates', async () => {
    nock(BASE)
      .get('/tenders')
      .query({ p: '1', status: 'open' })
      .reply(200, { data: [item(1), item(2)] });
    nock(BASE)
      .get('/tenders')
      .query({ p: '2', status: 'open' })
      .reply(200, { data: [item(2), { ...item(3), file: null }] });
    nock(BASE).get('/tenders').query({ p: '3', status: 'open' }).reply(200, { data: [] });

    const result = await newPlugin().fetch(source({ pages: 5 }), null);

    expect(result).toMatchObject({ status: 'ok', httpStatus: 200 });
    expect(result.tenders.map((t) => t.externalId)).toEqual(['1', '2', '3']);
    expect(result.tenders[0]).toEqual({
      externalId: '1',
      title: 'Road 1',
      organisation: 'PWD',
      closingAt: null,
      detailUrl: `${BASE}/t/1`,
      documentUrls: [`${BASE}/t/1/a%20b.pdf`],
    });
    expect(result.tenders[2]?.documentUrls).toEqual([]);
    expect(nock.isDone()).toBe(true);
  });

  it.each([
    [200, '{"error":"moved"}', 'layout_changed'],
    [200, 'not json', 'layout_changed'],
    [200, '{"data":[{"code":1}]}', 'layout_changed'],
    [403, '', 'blocked'],
    [429, '', 'rate_limited'],
    [502, '', 'error'],
  ])('HTTP %i %s -> %s', async (status, body, expected) => {
    nock(BASE).get('/tenders').query(true).reply(status, body);
    const result = await newPlugin().fetch(source(), null);
    expect(result).toMatchObject({ status: expected, tenders: [], httpStatus: status });
  });

  it.each([
    ['a missing field', { items_path: undefined }, /items_path/],
    ['an unknown value in params', { params: { t: '{{token}}' } }, /params\.t uses an unknown/],
  ])('%s makes the settings not valid, without a request', async (_name, overrides, error) => {
    const result = await newPlugin().fetch(source(overrides), null);
    expect(result.status).toBe('layout_changed');
    expect(result.error).toMatch(error);
  });

  it('keeps times as they are unless local_times is on', async () => {
    const fields = { ...settings.fields, closing_at: 'end' };
    const reply = { data: [{ ...item(1), end: '2026-12-25T11:00:00+00:00' }] };
    nock(BASE).get('/tenders').query(true).twice().reply(200, reply);
    const utc = await newPlugin().fetch(source({ fields }), null);
    expect(utc.tenders[0]?.closingAt).toBe('2026-12-25T11:00:00+00:00');
    const local = await newPlugin().fetch(source({ fields, local_times: true }), null);
    expect(local.tenders[0]?.closingAt).toBe('2026-12-25T11:00:00');
  });

  it('health: ok, blocked or down', async () => {
    const plugin = newPlugin();
    nock(BASE)
      .get('/tenders')
      .query(true)
      .reply(200, { data: [item(1)] });
    expect(await plugin.health(source())).toBe('ok');
    nock(BASE).get('/tenders').query(true).reply(403, '');
    expect(await plugin.health(source())).toBe('blocked');
    nock(BASE).get('/tenders').query(true).reply(200, '{}');
    expect(await plugin.health(source())).toBe('down');
  });
});

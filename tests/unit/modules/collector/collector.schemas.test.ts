import {
  createSourceSchema,
  isValidSchedule,
  runsQuerySchema,
  updateSourceSchema,
} from '../../../../src/modules/collector/collector.schemas';

const messages = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.error?.issues.map((issue) => issue.message);

const valid = {
  name: ' cppp ',
  type: 'website',
  base_url: 'https://eprocure.gov.in',
  schedule: '30 */3 * * *',
};

describe('isValidSchedule', () => {
  it.each(['*/10 * * * *', '0 */2 * * *', '30 */3 * * *', '0 6 * * 1-5'])('accepts %s', (s) => {
    expect(isValidSchedule(s)).toBe(true);
  });

  it.each(['', 'every hour', '99 * * * *', '* * * *', '0 * * * * *', '* * 32 * *'])(
    'rejects %j',
    (s) => {
      expect(isValidSchedule(s)).toBe(false);
    },
  );
});

describe('createSourceSchema', () => {
  it('trims the name and defaults settings to {}', () => {
    expect(createSourceSchema.parse(valid)).toEqual({ ...valid, name: 'cppp', settings: {} });
  });

  it('keeps the settings object', () => {
    const settings = { list_selector: '#activeTenders tr', pages: 3 };
    expect(createSourceSchema.parse({ ...valid, settings }).settings).toEqual(settings);
  });

  it('rejects a bad schedule with the API message', () => {
    expect(messages(createSourceSchema.safeParse({ ...valid, schedule: 'every hour' }))).toEqual([
      'schedule must be a valid cron expression.',
    ]);
  });

  it.each([
    [{ type: 'rss' }],
    [{ base_url: 'ftp://eprocure.gov.in' }],
    [{ base_url: 'not a url' }],
    [{ name: '   ' }],
    [{ name: 'x'.repeat(121) }],
    [{ settings: [] }],
    [{ settings: 'x' }],
  ])('rejects %j', (change) => {
    expect(createSourceSchema.safeParse({ ...valid, ...change }).success).toBe(false);
  });
});

describe('updateSourceSchema', () => {
  it.each(['active', 'paused'])('accepts status %s', (status) => {
    expect(updateSourceSchema.parse({ status })).toEqual({ status });
  });

  it.each([{}, { status: 'stopped' }])('rejects %j', (body) => {
    expect(messages(updateSourceSchema.safeParse(body))).toEqual([
      'status must be active or paused.',
    ]);
  });
});

describe('runsQuerySchema', () => {
  it('defaults limit to 20', () => {
    expect(runsQuerySchema.parse({})).toEqual({ limit: 20 });
  });

  it.each(['0', '51', '2.5', 'x'])('rejects limit %s', (limit) => {
    expect(runsQuerySchema.safeParse({ limit }).success).toBe(false);
  });
});

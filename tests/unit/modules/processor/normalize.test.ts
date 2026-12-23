import {
  fingerprintOf,
  normalize,
  parsePortalDate,
  stateOf,
} from '../../../../src/modules/processor/stages/normalize';

describe('parsePortalDate', () => {
  it.each([
    ['30-Dec-2026 03:00 PM', '2026-12-30T09:30:00.000Z'],
    ['23-12-2026 11:12 AM', '2026-12-23T05:42:00.000Z'],
    ['06/01/2027 11:00', '2027-01-06T05:30:00.000Z'],
    ['6.1.2027, 12:05 am', '2027-01-05T18:35:00.000Z'],
    ['06 January 2027 12:00 p.m.', '2027-01-06T06:30:00.000Z'],
    ['2026-12-25T11:00:00', '2026-12-25T05:30:00.000Z'],
    ['2026-12-25 11:00:00.000 IST', '2026-12-25T05:30:00.000Z'],
    ['2026-12-25T11:00:00Z', '2026-12-25T11:00:00.000Z'],
    ['2026-12-25T11:00:00+05:30', '2026-12-25T05:30:00.000Z'],
    ['30-Dec-2026', '2026-12-30T18:29:59.000Z'], // no time: the end of the day in India
  ])('%s -> %s', (text, iso) => {
    expect(parsePortalDate(text)?.toISOString()).toBe(iso);
  });

  it.each([
    '',
    'NA',
    'To be announced',
    '31-02-2027',
    '12/31/2026',
    '30-Foo-2026',
    '1-1-2027 25:00',
    '1-1-2027 13:00 PM',
  ])('does not guess %p', (text) => expect(parsePortalDate(text)).toBeNull());
});

describe('stateOf', () => {
  it.each([
    ['PWD Uttarakhand', 'UK'],
    ['Vocational Education and Skill Development Department Uttar Pradesh', 'UP'],
    ['GOVERNMENT OF ORISSA', 'OD'],
    ['Ministry of Defence, Department of Military Affairs', null],
    ['Joint Board of Punjab and Haryana', null],
    ['Goalpara Refinery', null],
  ])('%s -> %s', (organisation, state) => expect(stateOf(organisation)).toBe(state));
});

describe('fingerprintOf', () => {
  const base = fingerprintOf('R.C.C. Road, km 12-18', 'PWD', null);
  it('ignores case, spaces and punctuation', () => {
    expect(fingerprintOf('rcc  road km 12 18', 'P.W.D.', null)).toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });
  it('differs for another stretch, organisation, value or Hindi word', () => {
    expect(fingerprintOf('RCC Road km 18-24', 'PWD', null)).not.toBe(base);
    expect(fingerprintOf('RCC Road km 12-18', 'Jal Sansthan', null)).not.toBe(base);
    expect(fingerprintOf('RCC Road km 12-18', 'PWD', 2450000)).not.toBe(base);
    expect(fingerprintOf('कालसी', '', null)).not.toBe(fingerprintOf('कलस', '', null));
  });
});

it('normalize cleans a collected tender', () => {
  expect(
    normalize({
      correlation_id: 'c',
      source_id: 12,
      external_id: '2026_UKPWD_1',
      title: ' Road \n work ',
      organisation: 'PWD  Uttarakhand',
      closing_at: 'soon',
      detail_url: 'https://p.example.in/1',
      document_urls: ['https://p.example.in/a.pdf', 'https://p.example.in/a.pdf'],
      collected_at: '2026-12-22T10:03:00Z',
    }),
  ).toEqual({
    sourceId: 12,
    externalId: '2026_UKPWD_1',
    title: 'Road work',
    organisation: 'PWD Uttarakhand',
    state: 'UK',
    closingAt: null,
    fingerprint: fingerprintOf('Road work', 'PWD Uttarakhand', null),
    url: 'https://p.example.in/1',
    documentUrls: ['https://p.example.in/a.pdf'],
    collectedAt: new Date('2026-12-22T10:03:00Z'),
  });
});

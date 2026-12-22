import { rowHash, stableUrl } from '../../../../src/modules/collector/change-detection';

const tender = {
  externalId: '2026_PWD_101_1',
  title: 'Construction of rural road',
  organisation: 'Public Works Department',
  closingAt: '30-Dec-2026 03:00 PM',
  detailUrl: 'https://portal.example.in/app?page=Tender&id=101&session=T8s7',
  documentUrls: ['https://portal.example.in/docs/101.pdf'],
};

describe('stableUrl', () => {
  it.each([
    [
      'https://p.example.in/app;jsessionid=ABC123?page=Tender&id=101',
      'https://p.example.in/app?id=101&page=Tender',
    ],
    [
      'https://p.example.in/app?id=101&csrfToken=x9&_=1734870000&sid=42',
      'https://p.example.in/app?id=101',
    ],
    ['https://p.example.in/t/101#top', 'https://p.example.in/t/101'],
    ['not a url', 'not a url'],
  ])('%s -> %s', (input, expected) => {
    expect(stableUrl(input)).toBe(expected);
  });
});

describe('rowHash', () => {
  it('is a SHA-256 hex string', () => {
    expect(rowHash(tender)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores session ids, token params, extra spaces and document order', () => {
    const reloaded = {
      ...tender,
      title: '  Construction of   rural road ',
      detailUrl: 'https://portal.example.in/app?id=101&session=ZZ99&page=Tender',
      documentUrls: [...tender.documentUrls],
    };
    expect(rowHash(reloaded)).toBe(rowHash(tender));
    const twoDocs = { ...tender, documentUrls: ['https://x.in/b.pdf', 'https://x.in/a.pdf'] };
    const swapped = { ...tender, documentUrls: ['https://x.in/a.pdf', 'https://x.in/b.pdf'] };
    expect(rowHash(twoDocs)).toBe(rowHash(swapped));
  });

  it.each([
    ['title', { title: 'Construction of rural road (corrigendum)' }],
    ['closing date', { closingAt: '06-Jan-2027 03:00 PM' }],
    ['documents', { documentUrls: ['https://portal.example.in/docs/101-v2.pdf'] }],
    ['organisation', { organisation: 'PWD Division 2' }],
  ])('changes when the %s changes', (_what, change) => {
    expect(rowHash({ ...tender, ...change })).not.toBe(rowHash(tender));
  });
});

import type { BusinessProfile, ScoredTender } from '../../../../src/modules/matcher/matcher.types';
import { buildStats, scoreTender } from '../../../../src/modules/matcher/scoring';

const NOW = new Date('2026-12-20T00:00:00Z');
const profile = (over: Partial<BusinessProfile> = {}): BusinessProfile => ({
  userId: 1,
  description: 'We are a civil contractor in Dehradun doing roads and building work up to 5 crore.',
  states: ['UK'],
  minValue: 1_000_000,
  maxValue: 50_000_000,
  types: ['tender'],
  matchThreshold: 0.45,
  stats: { answers: 0, liked: {}, disliked: {} },
  updatedAt: NOW,
  ...over,
});
const tender = (over: Partial<ScoredTender> = {}): ScoredTender => ({
  id: 1,
  type: 'tender',
  title: 'Construction of RCC road, km 12 to 18, Vikasnagar',
  state: 'UK',
  district: 'Dehradun',
  value: 2_450_000,
  closingAt: new Date('2027-01-06T11:00:00Z'),
  openedAt: NOW,
  category: 'Road work',
  keywords: ['rcc road', 'side drains'],
  workDescription: null,
  ...over,
});
const score = (p = profile(), t = tender()) => scoreTender(p, t, NOW)?.score;

describe('scoreTender', () => {
  it('scores a tender that fits above the threshold, with facts as reasons', () => {
    const result = scoreTender(profile(), tender(), NOW)!;
    expect(result.score).toBeGreaterThan(0.6);
    expect(result.reasons).toEqual([
      'road work',
      'rcc road',
      'Dehradun district',
      'value in your range',
    ]);
  });

  it.each<[string, Partial<ScoredTender>]>([
    ['another state', { state: 'GA' }],
    ['too big', { value: 60_000_000 }],
    ['too small', { value: 10_000 }],
    ['closed', { closingAt: new Date('2026-12-19T00:00:00Z') }],
    ['another type', { type: 'auction' }],
  ])('leaves out a tender that fails a filter: %s', (_name, over) => {
    expect(score(profile(), tender(over))).toBeUndefined();
  });

  it('keeps a tender whose state and value are not known', () => {
    const result = scoreTender(
      profile(),
      tender({ state: null, district: null, value: null, closingAt: null }),
      NOW,
    )!;
    expect(result.score).toBeGreaterThanOrEqual(0.45);
    expect(result.reasons).toEqual(['road work', 'rcc road']);
  });

  it('does not match on general words or the place alone', () => {
    expect(
      score(
        profile(),
        tender({ title: 'Construction work, Dehradun', category: 'Civil work', keywords: [] }),
      ),
    ).toBeUndefined();
    expect(
      score(
        profile(),
        tender({ title: 'Supply of laptops', category: 'IT', keywords: ['laptop'] }),
      ),
    ).toBeUndefined();
  });

  it('matches Hindi words and other word forms', () => {
    const hindi = profile({ description: 'हम देहरादून में सड़क निर्माण का काम करते हैं और पुल बनाते हैं' });
    expect(
      score(hindi, tender({ title: 'सड़क मरम्मत', category: null, keywords: [] })),
    ).toBeGreaterThan(0);
  });

  it('learns only after 5 answers', () => {
    const liked = { road: 3, rcc: 3, side: 3, drain: 3 };
    const base = score()!;
    expect(score(profile({ stats: { answers: 4, liked, disliked: {} } }))).toBe(base);
    expect(score(profile({ stats: { answers: 5, liked, disliked: {} } }))).toBeCloseTo(
      Math.min(1, base + 0.15),
      2,
    );
    expect(score(profile({ stats: { answers: 5, liked: {}, disliked: liked } }))).toBeLessThan(
      base,
    );
    // Liked as often as disliked: no penalty.
    expect(score(profile({ stats: { answers: 6, liked, disliked: liked } }))).toBeGreaterThan(base);
  });
});

it('buildStats counts work terms, not general words', () => {
  expect(
    buildStats([
      { tender: tender(), relevant: true },
      { tender: tender({ category: 'Laptop supply', keywords: [] }), relevant: false },
    ]),
  ).toEqual({
    answers: 2,
    liked: { road: 1, rcc: 1, side: 1, drain: 1 },
    disliked: { laptop: 1 },
  });
});

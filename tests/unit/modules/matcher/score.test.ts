import { learnFrom, scoreTender } from '../../../../src/modules/matcher/score';
import type { ScoredTender } from '../../../../src/modules/matcher/score';
import { describeWork } from '../../../../src/modules/matcher/work-topics';

const NOW = Date.parse('2026-12-23T00:00:00Z');
const tender = (title: string, overrides: Partial<ScoredTender> = {}): ScoredTender => ({
  id: 1,
  title,
  organisation: 'PWD',
  state: 'UK',
  district: null,
  valueInr: 2_000_000,
  closingAt: new Date(NOW + 20 * 86_400_000),
  createdAt: new Date(NOW),
  about: '',
  ...overrides,
});
const profile = {
  description: 'Civil contractor in Dehradun doing road work',
  states: ['UK'],
  minValue: null,
  maxValue: 5_000_000,
  types: ['tender' as const],
  updatedAt: new Date(NOW),
};
const nothing = learnFrom([], []);
const score = (candidate: ScoredTender, learned = nothing) =>
  scoreTender(profile, candidate, learned, NOW);

describe('scoreTender', () => {
  it('finds the same work in other words and in Hindi', () => {
    for (const title of ['Bituminous overlay, km 12', 'ग्राम रामपुर में सड़क का निर्माण']) {
      expect(score(tender(title))?.reasons).toContain('road work');
    }
    expect(score(tender('Supply of laptops'))).toBeUndefined();
  });

  it('ranks the district of the profile and fresh tenders higher', () => {
    const plain = score(tender('Road'))!;
    const near = score(tender('Road', { district: 'Dehradun' }))!;
    const old = score(tender('Road', { createdAt: new Date(NOW - 40 * 86_400_000) }))!;
    expect(near.score).toBeGreaterThan(plain.score);
    expect(near.reasons).toContain('Dehradun district');
    expect(old.score).toBeLessThan(plain.score);
  });

  it('learns from answers, but a wrong area says nothing about the work', () => {
    const plain = score(tender('Road'))!.score;
    const learned = (signal: 'relevant' | 'not_relevant', reason: 'wrong_area' | null) =>
      learnFrom([{ tenderId: 1, signal, reason }], [tender('Road')]);
    expect(score(tender('Road'), learned('relevant', null))!.score).toBeGreaterThan(plain);
    expect(score(tender('Road'), learned('not_relevant', null))!.score).toBeLessThan(plain);
    expect(score(tender('Road'), learned('not_relevant', 'wrong_area'))!.score).toBe(plain);
  });

  it('stays between 0 and 1', () => {
    const best = score(tender('Road work in Dehradun', { district: 'Dehradun' }))!.score;
    expect(best).toBeLessThanOrEqual(1);
    expect(best).toBeGreaterThan(0.5);
  });
});

describe('describeWork', () => {
  it('takes IT for computers only in capitals', () => {
    expect([...describeWork('Annual IT support').topics]).toEqual(['IT and computers']);
    expect([...describeWork('We make it well').topics]).toEqual([]);
  });
});

import type { BusinessProfile, FeedbackStats, Match, ScoredTender } from './matcher.types';

/** Feedback changes the ranking only after this many answers (matcher.md, Safeguards). */
export const MIN_ANSWERS = 5;
const DAY_MS = 86_400_000;

const STOP_WORDS = new Set(
  (
    'a an and are as at be been but by class do does doing etc for from has have in into is it its ' +
    'km lakh lakhs crore crores no nos not of on or our per rs she that the their them they this to ' +
    'under up us upto was we were which who will with year years you your all any other various ' +
    'government govt department dept office district state block village near company firm business ' +
    'pvt ltd limited private tender nit bid small medium large based located area region experience'
  ).split(' '),
);
/** Words that say little about the kind of work: they never make a match alone. */
const GENERIC = new Set(
  (
    'work construction supply service repair maintenance building material equipment item project ' +
    'provide installation contractor contract supplier improvement development renovation general ' +
    'civil purchase procurement operation new annual rate'
  )
    .split(' ')
    .map(stem),
);

/** Light stemming, enough to bring "roads" and "road", "supplying" and "supply" together. */
function stem(word: string): string {
  if (word.length > 5 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 6 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 4 && /(ches|shes|sses|xes)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !/(ss|us|is)$/.test(word)) return word.slice(0, -1);
  return word;
}

export function terms(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return new Set(
    words
      .filter((word) => word.length > 1 && !STOP_WORDS.has(word) && !/^\d+$/.test(word))
      .map(stem),
  );
}

const textOf = (tender: ScoredTender): string =>
  [tender.title, tender.category, ...tender.keywords, tender.workDescription].join(' ');

/** The terms that say what kind of work a tender is. Feedback is counted by these. */
export function workTerms(tender: ScoredTender): string[] {
  const place = terms(`${tender.district ?? ''}`);
  return [...terms([tender.category, ...tender.keywords].join(' ') || tender.title)].filter(
    (term) => !GENERIC.has(term) && !place.has(term),
  );
}

/** Share of the tender's work terms that the counts know, 0 to 1. */
function known(work: string[], counts: Record<string, number>): number {
  if (work.length === 0) return 0;
  return work.filter((term) => (counts[term] ?? 0) > 0).length / work.length;
}

export function passesFilters(profile: BusinessProfile, tender: ScoredTender, now: Date): boolean {
  if (!profile.types.includes(tender.type)) return false;
  if (tender.state !== null && !profile.states.includes(tender.state)) return false;
  if (tender.closingAt !== null && tender.closingAt <= now) return false;
  if (tender.value === null) return true;
  return tender.value >= (profile.minValue ?? 0) && tender.value <= (profile.maxValue ?? Infinity);
}

/**
 * 0.55 similarity + 0.20 rule fit + 0.15 feedback affinity + 0.10 freshness - penalty
 * (matcher.md, Scoring). Similarity compares words until the embedding stage exists.
 * Returns undefined when the tender is filtered out or shares no work with the profile.
 */
export function scoreTender(
  profile: BusinessProfile,
  tender: ScoredTender,
  now: Date,
): Omit<Match, 'tenderId'> | undefined {
  if (!passesFilters(profile, tender, now)) return undefined;
  const wanted = terms(profile.description);
  const place = terms(tender.district ?? '');
  const shared = [...terms(textOf(tender))].filter((term) => wanted.has(term) && !place.has(term));
  const specific = shared.filter((term) => !GENERIC.has(term));
  if (specific.length === 0) return undefined;
  const similarity = Math.min(1, (specific.length + 0.3 * (shared.length - specific.length)) / 2);

  const nearby = [...place].some((term) => wanted.has(term));
  const ruleFit =
    (tender.value === null ? 0.25 : 0.5) + (nearby ? 0.5 : tender.state === null ? 0.1 : 0.3);

  const daysLeft = tender.closingAt ? (tender.closingAt.getTime() - now.getTime()) / DAY_MS : 7;
  const age = Math.max(0, (now.getTime() - tender.openedAt.getTime()) / DAY_MS);
  const freshness = (Math.min(1, daysLeft / 14) + Math.max(0, 1 - age / 30)) / 2;

  const learned = profile.stats.answers >= MIN_ANSWERS;
  const work = workTerms(tender);
  const affinity = learned ? known(work, profile.stats.liked) : 0;
  const penalty = learned ? 0.25 * known(work, onlyDisliked(profile.stats)) : 0;

  const score = 0.55 * similarity + 0.2 * ruleFit + 0.15 * affinity + 0.1 * freshness - penalty;
  return {
    score: Math.round(Math.min(1, Math.max(0, score)) * 1000) / 1000,
    reasons: reasonsFor(tender, specific, nearby),
  };
}

function onlyDisliked({ liked, disliked }: FeedbackStats): Record<string, number> {
  return Object.fromEntries(
    Object.entries(disliked).filter(([term, count]) => count > (liked[term] ?? 0)),
  );
}

/** Facts for "Why it fits": the shared work, the place and the value. */
function reasonsFor(tender: ScoredTender, specific: string[], nearby: boolean): string[] {
  const hits = new Set(specific);
  const names = [tender.category, ...tender.keywords]
    .filter((name): name is string => !!name)
    .filter((name) => [...terms(name)].some((term) => hits.has(term)))
    .map((name) => name.toLowerCase());
  const reasons = [...new Set(names.length > 0 ? names : specific)].slice(0, 2);
  if (tender.district && nearby) reasons.push(`${tender.district} district`);
  else if (tender.state) reasons.push('in your states');
  if (tender.value !== null) reasons.push('value in your range');
  return reasons;
}

/** Counts work terms over all answers of a user. */
export function buildStats(answers: { tender: ScoredTender; relevant: boolean }[]): FeedbackStats {
  const liked = new Map<string, number>();
  const disliked = new Map<string, number>();
  for (const { tender, relevant } of answers) {
    const counts = relevant ? liked : disliked;
    for (const term of workTerms(tender)) counts.set(term, (counts.get(term) ?? 0) + 1);
  }
  return {
    answers: answers.length,
    liked: Object.fromEntries(liked),
    disliked: Object.fromEntries(disliked),
  };
}

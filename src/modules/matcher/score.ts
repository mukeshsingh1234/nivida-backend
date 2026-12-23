import type { BusinessProfile, Signal } from './matcher.types';
import { describeWork, wordsOf } from './work-topics';

const DAY_MS = 24 * 60 * 60_000;

export type ScoredTender = {
  id: number;
  title: string;
  organisation: string;
  state: string | null;
  district: string | null;
  valueInr: number | null;
  closingAt: Date | null;
  createdAt: Date;
  about: string;
};

export type Learned = { liked: Map<string, number>; disliked: Map<string, number> };

const workOf = (tender: ScoredTender) => describeWork(`${tender.title} ${tender.about}`);

/** Kinds of work of the tenders a user liked (or saved) and did not like. */
export function learnFrom(
  signals: Pick<Signal, 'tenderId' | 'signal' | 'reason'>[],
  tenders: ScoredTender[],
): Learned {
  const byId = new Map(tenders.map((tender) => [tender.id, tender]));
  const learned: Learned = { liked: new Map(), disliked: new Map() };
  for (const { tenderId, signal, reason } of signals) {
    const tender = byId.get(tenderId);
    if (!tender) continue;
    // "Wrong area" or "too big" says nothing against this kind of work.
    if (signal === 'not_relevant' && reason !== null && reason !== 'wrong_work') continue;
    const counts = signal === 'not_relevant' ? learned.disliked : learned.liked;
    for (const topic of workOf(tender).topics) counts.set(topic, (counts.get(topic) ?? 0) + 1);
  }
  return learned;
}

const share = (count: number) => Math.min(count, 3) / 3;

/**
 * matcher.md, Phase 2: 0.55 similarity + 0.20 rule fit + 0.15 feedback + 0.10 freshness - penalty.
 * Until an embedding model is chosen, similarity compares kinds of work and words. Undefined when
 * the tender is about other work than the profile. Hard filters are applied before.
 */
export function scoreTender(
  profile: BusinessProfile,
  tender: ScoredTender,
  learned: Learned,
  now: number,
): { score: number; reasons: string[] } | undefined {
  const wanted = describeWork(profile.description);
  const offered = workOf(tender);
  const topics = [...offered.topics].filter((topic) => wanted.topics.has(topic));
  const words = [...offered.words].filter((word) => wanted.words.has(word)).length;
  if (wanted.topics.size > 0 && topics.length === 0 && words === 0) return undefined;

  // The first shared kind of work counts most; more of them and shared words add to it.
  const similarity = Math.min(
    1,
    (topics.length > 0 ? 0.6 + 0.1 * (topics.length - 1) : 0) + 0.1 * Math.min(words, 4),
  );

  const inDistrict =
    tender.district !== null && wordsOf(tender.district).every((word) => wanted.words.has(word));
  const inState = tender.state !== null && profile.states.includes(tender.state);
  const hasRange = profile.minValue !== null || profile.maxValue !== null;
  const inRange = hasRange && tender.valueInr !== null; // the hard filter has checked the limits
  const ruleFit = (inState ? 0.4 : 0) + (inDistrict ? 0.2 : 0) + (inRange || !hasRange ? 0.4 : 0);

  const count = (counts: Map<string, number>) =>
    Math.max(0, ...[...offered.topics].map((topic) => counts.get(topic) ?? 0));
  const affinity = share(count(learned.liked));
  const penalty = 0.15 * share(count(learned.disliked));

  const ageDays = (now - tender.createdAt.getTime()) / DAY_MS;
  const daysLeft = tender.closingAt ? (tender.closingAt.getTime() - now) / DAY_MS : 7;
  const freshness =
    0.5 * Math.max(0, 1 - Math.floor(ageDays) / 30) + 0.5 * Math.min(1, Math.floor(daysLeft) / 14);

  const score = 0.55 * similarity + 0.2 * ruleFit + 0.15 * affinity + 0.1 * freshness - penalty;
  const reasons = [
    ...topics.slice(0, 2),
    inDistrict ? `${tender.district} district` : inState ? 'in your state' : null,
    inRange ? 'value in your range' : null,
    affinity > 0 ? 'similar to tenders you liked' : null,
  ].filter((reason) => reason !== null);
  return { score: Math.round(Math.min(1, Math.max(0, score)) * 100) / 100, reasons };
}

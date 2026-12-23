import { NotFoundError } from '../../shared/utils/errors';
import type { AppError } from '../../shared/utils/errors';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import type { MatchTender, ProcessorService } from '../processor';
import type { MatcherMetrics } from './matcher.metrics';
import type { MatcherRepository } from './matcher.repository';
import type { BusinessProfileInput, FeedbackInput, RecommendationsQuery } from './matcher.schemas';
import type { BusinessProfile } from './matcher.types';
import { learnFrom, scoreTender } from './score';

const DAY_MS = 24 * 60 * 60_000;

export type Recommendation = {
  tender: MatchTender;
  score: number;
  reasons: string[];
  saved: boolean;
};
export type RecommendationsPage = { items: Recommendation[]; nextCursor: string | null };

export type MatcherServiceDeps = {
  repo: MatcherRepository;
  metrics: MatcherMetrics;
  tenders: Pick<ProcessorService, 'findForMatching' | 'getTender'>;
  now?: () => number;
};

const larger = (a: number | null, b: number | undefined) => (a === null ? b : Math.max(a, b ?? a));
const smaller = (a: number | null, b: number | undefined) => (a === null ? b : Math.min(a, b ?? a));

export class MatcherService {
  private readonly now: () => number;

  constructor(private readonly deps: MatcherServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  async getProfile(userId: number): Promise<Result<BusinessProfile, AppError>> {
    const profile = await this.deps.repo.findProfile(userId);
    return profile ? ok(profile) : err(new NotFoundError());
  }

  async saveProfile(
    userId: number,
    input: BusinessProfileInput,
  ): Promise<Result<BusinessProfile, AppError>> {
    return ok(
      await this.deps.repo.saveProfile(userId, {
        description: input.description,
        states: input.states,
        minValue: input.min_value ?? null,
        maxValue: input.max_value ?? null,
        types: input.types,
      }),
    );
  }

  /**
   * The feed, best match first. Scores are computed for every request, so a new profile or answer
   * counts at once. Without a profile the feed is empty.
   */
  async recommend(
    userId: number,
    query: RecommendationsQuery,
  ): Promise<Result<RecommendationsPage, AppError>> {
    const { repo, tenders } = this.deps;
    const [profile, signals] = await Promise.all([
      repo.findProfile(userId),
      repo.findSignals(userId),
    ]);
    if (!profile) return ok({ items: [], nextCursor: null });

    const now = this.now();
    const states = profile.states.filter((state) => !query.state || state === query.state);
    const candidates =
      states.length === 0
        ? []
        : await tenders.findForMatching({
            states,
            types: profile.types,
            minValue: larger(profile.minValue, query.min_value),
            maxValue: smaller(profile.maxValue, query.max_value),
            closingBefore: query.closing_within_days
              ? new Date(now + query.closing_within_days * DAY_MS)
              : undefined,
          });
    const learned = learnFrom(
      signals,
      signals.length > 0
        ? await tenders.findForMatching({ ids: signals.map((signal) => signal.tenderId) })
        : [],
    );
    const hidden = idsOf(signals, 'not_relevant');
    const saved = idsOf(signals, 'saved');

    const ranked = candidates
      .filter((tender) => !hidden.has(tender.id) && (!query.state || tender.state !== null))
      .flatMap((tender) => {
        const scored = scoreTender(profile, tender, learned, now);
        return scored ? [{ tender, ...scored, saved: saved.has(tender.id) }] : [];
      })
      .sort((a, b) => b.score - a.score || b.tender.id - a.tender.id);
    const { cursor, limit } = query;
    const rest = cursor
      ? ranked.filter(
          ({ score, tender }) =>
            score < cursor.score || (score === cursor.score && tender.id < cursor.id),
        )
      : ranked;
    const items = rest.slice(0, limit);
    const last = items.at(-1);
    return ok({
      items,
      nextCursor:
        last && rest.length > limit
          ? Buffer.from(`${last.score}:${last.tender.id}`).toString('base64url')
          : null,
    });
  }

  async setSaved(
    userId: number,
    tenderId: number,
    saved: boolean,
  ): Promise<Result<void, AppError>> {
    const tender = await this.deps.tenders.getTender(tenderId);
    if (tender.isErr()) return err(tender.error);
    await this.deps.repo.setSaved(userId, tenderId, saved);
    return ok(undefined);
  }

  async giveFeedback(userId: number, input: FeedbackInput): Promise<Result<Date, AppError>> {
    const tender = await this.deps.tenders.getTender(input.tender_id);
    if (tender.isErr()) return err(tender.error);
    const reason = input.relevant ? null : (input.reason ?? null);
    const at = await this.deps.repo.saveAnswer(userId, input.tender_id, input.relevant, reason);
    this.deps.metrics.feedback.inc({ relevant: String(input.relevant), via: 'app' });
    return ok(at);
  }

  async resetFeedback(userId: number): Promise<Result<void, AppError>> {
    await this.deps.repo.clearAnswers(userId);
    return ok(undefined);
  }
}

const idsOf = (signals: { tenderId: number; signal: string }[], wanted: string) =>
  new Set(signals.filter(({ signal }) => signal === wanted).map(({ tenderId }) => tenderId));

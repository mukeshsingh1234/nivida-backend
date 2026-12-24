import { randomUUID } from 'node:crypto';

import { withTransaction } from '../../database/db';
import type { Db } from '../../database/db';
import { JobError } from '../../shared/queue/queue';
import type { Job, Queue } from '../../shared/queue/queue';
import { AppError, NotFoundError } from '../../shared/utils/errors';
import { logger } from '../../shared/utils/logger';
import { err, ok } from '../../shared/utils/result';
import type { Result } from '../../shared/utils/result';
import type { ProcessorService, TenderDetail, TenderView } from '../processor';
import { signFeedbackToken, verifyFeedbackToken } from './feedback-token';
import type { FeedbackClaim } from './feedback-token';
import type { MatcherMetrics } from './matcher.metrics';
import type { MatcherRepository } from './matcher.repository';
import type { RecommendationsQuery } from './matcher.schemas';
import type { Answer, BusinessProfile, Match, ProfileInput, UserState } from './matcher.types';
import { buildStats, scoreTender } from './scoring';

export type { Answer, BusinessProfile, Match, ProfileInput, UserState } from './matcher.types';

/** The parts of the processor's public service the matcher uses. */
export type Tenders = Pick<
  ProcessorService,
  'findTender' | 'findTenders' | 'findChange' | 'listOpenTenders'
>;

export type MatcherServiceDeps = {
  db: Db;
  repo: MatcherRepository;
  queue: Queue;
  tenders: Tenders;
  metrics: MatcherMetrics;
  /** Signs the feedback links. */
  linkSecret: string;
  now?: () => Date;
};

export type Recommendation = { tender: TenderView; match: Match; state: UserState };
export type RecommendationsPage = { items: Recommendation[]; nextCursor: string | null };

/** A user sees at most this many ranked tenders, however many match. */
export const MAX_MATCHES = 1000;
const PROFILE_BATCH = 500;
const TENDER_BATCH = 500;
const ANSWERS_FOR_STATS = 500;
const DAY_MS = 86_400_000;

type Ranked = { tender: TenderView; match: Match; key: number };

const encodeCursor = ({ key, tender }: Ranked): string =>
  Buffer.from(JSON.stringify({ k: key, id: tender.id })).toString('base64url');

/** A cursor that is not ours starts from the first page. */
function decodeCursor(cursor: string | undefined): { k: number; id: number } | undefined {
  if (!cursor) return undefined;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as Record<
      string,
      unknown
    >;
    return typeof value?.k === 'number' && typeof value.id === 'number'
      ? { k: value.k, id: value.id }
      : undefined;
  } catch {
    return undefined;
  }
}

export class MatcherService {
  private readonly now: () => Date;

  constructor(private readonly deps: MatcherServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async getProfile(userId: number): Promise<Result<BusinessProfile, AppError>> {
    const profile = await this.deps.repo.findProfile(userId);
    return profile ? ok(profile) : err(new NotFoundError());
  }

  /** The matches are worked out again in a job, so the answer does not wait for them. */
  async saveProfile(
    userId: number,
    input: ProfileInput,
  ): Promise<Result<BusinessProfile, AppError>> {
    return withTransaction<BusinessProfile, AppError>(this.deps.db, async (tx) => {
      const profile = await this.deps.repo.saveProfile(tx, userId, input);
      await this.publishProfileSaved(userId, tx);
      return ok(profile);
    });
  }

  private publishProfileSaved(userId: number, tx: Parameters<Queue['publish']>[2]): Promise<void> {
    return this.deps.queue.publish(
      'profile.saved',
      { correlation_id: randomUUID(), user_id: userId },
      tx,
    );
  }

  /**
   * Handles tender.created and tender.amended: one tender against every profile. A change is also
   * told to the users who know the tender.
   */
  async handleTender(job: Pick<Job, 'topic' | 'payload'>): Promise<Result<void, JobError>> {
    const tenderId = Number(job.payload.tender_id);
    if (!Number.isSafeInteger(tenderId)) return err(JobError.permanent('tender_id is not valid'));
    const [tender] = await this.deps.tenders.findTenders([tenderId]);
    if (!tender) return err(JobError.permanent(`tender ${tenderId} does not exist`));

    const now = this.now();
    const open = tender.status === 'open' || tender.status === 'amended';
    // Before matching, which removes the matches that no longer fit.
    if (open && job.topic === 'tender.amended') await this.publishChange(job.payload, tenderId);
    let after = 0;
    let checked = 0;
    let found = 0;
    for (;;) {
      const profiles = await this.deps.repo.listProfiles(after, PROFILE_BATCH);
      const results = profiles.map((profile) => ({
        profile,
        result: open ? this.match(profile, tender, now) : undefined,
      }));
      // Most profiles do not fit, so they are handled together (tests/load).
      const others = results.filter(({ result }) => !result).map(({ profile }) => profile.userId);
      if (others.length > 0) {
        await withTransaction<void, never>(this.deps.db, async (tx) => {
          await this.deps.repo.deleteMatches(tx, tenderId, others);
          return ok(undefined);
        });
      }
      for (const { profile, result } of results) {
        if (!result) continue;
        await withTransaction<void, never>(this.deps.db, async (tx) => {
          const created = await this.deps.repo.upsertMatch(tx, profile.userId, result);
          found += 1;
          if (created) {
            this.deps.metrics.matches.inc();
            await this.deps.queue.publish(
              'match.found',
              {
                correlation_id: job.payload.correlation_id,
                user_id: profile.userId,
                tender_id: tenderId,
                score: result.score,
                reasons: result.reasons,
                kind: 'new',
              },
              tx,
            );
          }
          return ok(undefined);
        });
      }
      checked += profiles.length;
      if (profiles.length < PROFILE_BATCH) break;
      after = profiles[profiles.length - 1]!.userId;
    }
    this.deps.metrics.candidates.observe(checked);
    logger.info('tender matched', { tender_id: tenderId, profiles: checked, matches: found });
    return ok(undefined);
  }

  /**
   * One match.found of kind amendment for each user to tell. Repeating the job publishes them
   * again; the notifier sends one alert per user, channel and version.
   */
  private async publishChange(payload: Job['payload'], tenderId: number): Promise<void> {
    const version = Number(payload.version_no);
    if (!Number.isSafeInteger(version)) return;
    const change = await this.deps.tenders.findChange(tenderId, version);
    if (!change) return;
    const userIds = await this.deps.repo.listUsersToTell(tenderId, change.at);
    await withTransaction<void, never>(this.deps.db, async (tx) => {
      for (const userId of userIds) {
        await this.deps.queue.publish(
          'match.found',
          {
            correlation_id: payload.correlation_id,
            user_id: userId,
            tender_id: tenderId,
            reasons: [],
            kind: 'amendment',
            version_no: version,
          },
          tx,
        );
      }
      return ok(undefined);
    });
    logger.info('tender change published', { tender_id: tenderId, users: userIds.length });
  }

  /**
   * Handles profile.saved and feedback.received: learns from the user's answers and ranks every
   * open tender again. It sends no alerts, so a new profile does not start with a flood of them.
   */
  async handleProfile(job: Pick<Job, 'payload'>): Promise<Result<void, JobError>> {
    const userId = Number(job.payload.user_id);
    if (!Number.isSafeInteger(userId)) return err(JobError.permanent('user_id is not valid'));
    const { repo, tenders } = this.deps;
    const profile = await repo.findProfile(userId);
    if (!profile) return ok(undefined);

    const answers = await repo.listAnswers(userId, ANSWERS_FOR_STATS);
    const answered = new Map(
      (await tenders.findTenders(answers.map(({ tenderId }) => tenderId))).map((t) => [t.id, t]),
    );
    profile.stats = buildStats(
      answers.flatMap(({ tenderId, relevant }) => {
        const tender = answered.get(tenderId);
        return tender ? [{ tender, relevant }] : [];
      }),
    );
    await repo.saveStats(userId, profile.stats);

    const now = this.now();
    const matches: Match[] = [];
    for (let after = 0; ;) {
      const batch = await tenders.listOpenTenders(after, TENDER_BATCH);
      for (const tender of batch) {
        const match = this.match(profile, tender, now);
        if (match) matches.push(match);
      }
      if (batch.length < TENDER_BATCH) break;
      after = batch[batch.length - 1]!.id;
    }
    await withTransaction<void, never>(this.deps.db, async (tx) => {
      await repo.replaceMatches(tx, userId, matches);
      return ok(undefined);
    });
    logger.info('profile matched', { user_id: userId, matches: matches.length });
    return ok(undefined);
  }

  private match(profile: BusinessProfile, tender: TenderView, now: Date): Match | undefined {
    const scored = scoreTender(profile, tender, now);
    if (!scored || scored.score < profile.matchThreshold) return undefined;
    return { tenderId: tender.id, ...scored };
  }

  /**
   * The feed, best match first; or, with saved, the saved tenders by closing date, those that
   * already closed last.
   */
  async listRecommendations(
    userId: number,
    query: RecommendationsQuery,
  ): Promise<Result<RecommendationsPage, AppError>> {
    const now = this.now();
    const ranked = query.saved
      ? await this.rankSaved(userId, now)
      : await this.rankMatches(userId, now);
    const until = query.closing_within_days
      ? now.getTime() + query.closing_within_days * DAY_MS
      : undefined;
    const after = decodeCursor(query.cursor);
    const rest = ranked.filter(({ tender, key }) => {
      if (query.state && tender.state !== query.state) return false;
      if (query.min_value !== undefined && (tender.value ?? -1) < query.min_value) return false;
      if (query.max_value !== undefined && (tender.value ?? Infinity) > query.max_value)
        return false;
      if (until !== undefined) {
        const closing = tender.closingAt?.getTime();
        if (closing === undefined || closing <= now.getTime() || closing > until) return false;
      }
      return !after || key > after.k || (key === after.k && tender.id < after.id);
    });
    const page = rest.slice(0, query.limit);
    const states = await this.deps.repo.findStates(
      userId,
      page.map(({ tender }) => tender.id),
    );
    return ok({
      items: page.map(({ tender, match }) => ({ tender, match, state: states.get(tender.id)! })),
      nextCursor: rest.length > page.length ? encodeCursor(page[page.length - 1]!) : null,
    });
  }

  private async rankMatches(userId: number, now: Date): Promise<Ranked[]> {
    const matches = await this.deps.repo.listMatches(userId, MAX_MATCHES);
    const byId = new Map(matches.map((match) => [match.tenderId, match]));
    const tenders = await this.deps.tenders.findTenders([...byId.keys()]);
    return tenders
      .filter(
        ({ status, closingAt }) =>
          (status === 'open' || status === 'amended') && (!closingAt || closingAt > now),
      )
      .map((tender) => {
        const match = byId.get(tender.id)!;
        return { tender, match, key: -match.score };
      })
      .sort((a, b) => a.key - b.key || b.tender.id - a.tender.id);
  }

  private async rankSaved(userId: number, now: Date): Promise<Ranked[]> {
    const ids = await this.deps.repo.listSaved(userId, MAX_MATCHES);
    const matches = new Map(
      (await this.deps.repo.findMatches(userId, ids)).map((match) => [match.tenderId, match]),
    );
    const profile = await this.deps.repo.findProfile(userId);
    return (await this.deps.tenders.findTenders(ids))
      .map((tender) => {
        // A saved tender need not be a match any more; it still gets a score to show.
        const scored = matches.get(tender.id) ?? (profile && scoreTender(profile, tender, now));
        const match = { score: 0, reasons: [], ...scored, tenderId: tender.id };
        const closing = tender.closingAt?.getTime();
        // Open: soonest first. No date: after them. Closed: at the end, latest first.
        const key =
          closing === undefined ? 5e15 : closing > now.getTime() ? closing : 9e15 - closing;
        return { tender, match, key };
      })
      .sort((a, b) => a.key - b.key || b.tender.id - a.tender.id);
  }

  async getTender(
    userId: number,
    tenderId: number,
  ): Promise<Result<{ tender: TenderDetail; state: UserState }, AppError>> {
    const tender = await this.deps.tenders.findTender(tenderId);
    if (!tender) return err(new NotFoundError('TENDER_NOT_FOUND'));
    const states = await this.deps.repo.findStates(userId, [tenderId]);
    return ok({ tender, state: states.get(tenderId)! });
  }

  async setSaved(
    userId: number,
    tenderId: number,
    saved: boolean,
  ): Promise<Result<void, AppError>> {
    if (!(await this.tenderExists(tenderId))) return err(new NotFoundError('TENDER_NOT_FOUND'));
    if (saved) await this.deps.repo.save(userId, tenderId);
    else await this.deps.repo.unsave(userId, tenderId);
    return ok(undefined);
  }

  private async tenderExists(tenderId: number): Promise<boolean> {
    return (await this.deps.tenders.findTenders([tenderId])).length > 0;
  }

  async giveFeedback(
    claim: FeedbackClaim,
    reason: Answer['reason'],
    via: 'app' | 'link' = 'app',
  ): Promise<Result<{ recordedAt: Date }, AppError>> {
    const { userId, tenderId, relevant, channel } = claim;
    if (!(await this.tenderExists(tenderId))) return err(new NotFoundError('TENDER_NOT_FOUND'));
    // A reason explains why a tender does not fit; with "relevant" it has no meaning.
    const answer = { relevant, reason: relevant ? null : reason };
    const result = await withTransaction<{ recordedAt: Date }, AppError>(
      this.deps.db,
      async (tx) => {
        const recordedAt = await this.deps.repo.saveAnswer(tx, userId, tenderId, answer, channel);
        await this.deps.queue.publish(
          'feedback.received',
          {
            correlation_id: randomUUID(),
            user_id: userId,
            tender_id: tenderId,
            signal: relevant ? 'relevant' : 'not_relevant',
            reason: answer.reason,
          },
          tx,
        );
        return ok({ recordedAt });
      },
    );
    if (result.isOk()) this.deps.metrics.feedback.inc({ relevant: String(relevant), via });
    return result;
  }

  async resetFeedback(userId: number): Promise<Result<void, AppError>> {
    return withTransaction<void, AppError>(this.deps.db, async (tx) => {
      await this.deps.repo.deleteAnswers(tx, userId);
      await this.publishProfileSaved(userId, tx);
      return ok(undefined);
    });
  }

  /** Public service for the notifier: the token of a one-tap feedback link. */
  feedbackToken(claim: FeedbackClaim): string {
    return signFeedbackToken(claim, this.deps.linkSecret, this.now());
  }

  async readFeedbackLink(
    token: string,
  ): Promise<Result<{ claim: FeedbackClaim; title: string }, AppError>> {
    const claim = verifyFeedbackToken(token, this.deps.linkSecret, this.now());
    const [tender] = claim ? await this.deps.tenders.findTenders([claim.tenderId]) : [];
    if (!claim || !tender) return err(new AppError('FEEDBACK_LINK_INVALID'));
    return ok({ claim, title: tender.title });
  }

  async answerFeedbackLink(
    token: string,
    reason: Answer['reason'],
  ): Promise<Result<FeedbackClaim, AppError>> {
    const link = await this.readFeedbackLink(token);
    if (link.isErr()) return err(link.error);
    const { claim } = link.value;
    return (await this.giveFeedback(claim, reason, 'link')).map(() => claim);
  }
}

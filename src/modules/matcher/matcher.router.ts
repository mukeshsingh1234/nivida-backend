import { Router } from 'express';
import type { Request, Response } from 'express';

import { requireAuth } from '../../shared/middleware/auth';
import { createRateLimit } from '../../shared/middleware/rate-limit';
import { validate } from '../../shared/middleware/validate-request';
import { toIsoUtc } from '../../shared/utils/time';
import {
  businessProfileSchema,
  feedbackLinkParamsSchema,
  feedbackLinkSchema,
  feedbackSchema,
  recommendationsQuerySchema,
  tenderParamsSchema,
} from './matcher.schemas';
import type {
  BusinessProfileBody,
  BusinessProfileInput,
  FeedbackInput,
  FeedbackLinkInfo,
  FeedbackLinkInput,
  FeedbackLinkParams,
  FeedbackLinkResult,
  FeedbackResult,
  RecommendationBody,
  RecommendationsPageBody,
  RecommendationsQuery,
  TenderBody,
  TenderParams,
} from './matcher.schemas';
import type { BusinessProfile, MatcherService, Recommendation } from './matcher.service';

const iso = (date: Date | null) => (date ? toIsoUtc(date) : null);
/** The signed-in user; requireAuth has run before every handler that calls this. */
const userId = (res: Response): number => res.locals.user?.id ?? 0;

const profileBody = (profile: BusinessProfile): BusinessProfileBody => ({
  description: profile.description,
  states: profile.states,
  min_value: profile.minValue,
  max_value: profile.maxValue,
  types: profile.types,
  updated_at: toIsoUtc(profile.updatedAt),
});

const recommendationBody = ({ tender, match, state }: Recommendation): RecommendationBody => ({
  tender_id: tender.id,
  title: tender.title,
  department: tender.department,
  state: tender.state,
  value: tender.value,
  closing_at: iso(tender.closingAt),
  status: tender.status,
  score: match.score,
  reasons: match.reasons,
  documents_locked: tender.documentsLocked,
  saved: state.saved,
  feedback: state.feedback,
});

/** Business profile, recommendations, tenders and feedback (api-contracts.md). */
export function createMatcherRouter(deps: { service: MatcherService; jwtSecret: string }): Router {
  const { service } = deps;
  const router = Router();
  const auth = requireAuth(deps.jwtSecret);

  router.get('/me/business_profile', auth, async (_req, res, next) => {
    const result = await service.getProfile(userId(res));
    result.match((profile) => res.json(profileBody(profile)), next);
  });

  router.put(
    '/me/business_profile',
    auth,
    validate({ body: businessProfileSchema }),
    async (req, res, next) => {
      const { description, states, min_value, max_value, types } = req.body as BusinessProfileInput;
      const result = await service.saveProfile(userId(res), {
        description,
        states,
        types,
        minValue: min_value ?? null,
        maxValue: max_value ?? null,
      });
      result.match((profile) => res.json(profileBody(profile)), next);
    },
  );

  router.get(
    '/recommendations',
    auth,
    validate({ query: recommendationsQuerySchema }),
    async (req, res, next) => {
      const query = req.query as unknown as RecommendationsQuery;
      const result = await service.listRecommendations(userId(res), query);
      result.match(
        ({ items, nextCursor }) =>
          res.json({
            items: items.map(recommendationBody),
            next_cursor: nextCursor,
          } satisfies RecommendationsPageBody),
        next,
      );
    },
  );

  router.get(
    '/tenders/:id',
    auth,
    validate({ params: tenderParamsSchema }),
    async (req, res, next) => {
      const { id } = req.params as unknown as TenderParams;
      const result = await service.getTender(userId(res), id);
      result.match(
        ({ tender, state }) =>
          res.json({
            id: tender.id,
            title: tender.title,
            nit_number: tender.nitNumber,
            department: tender.department,
            state: tender.state,
            value: tender.value,
            emd: tender.emd,
            published_at: iso(tender.publishedAt),
            closing_at: iso(tender.closingAt),
            status: tender.status,
            tender_fee: tender.tenderFee,
            completion_period_days: tender.completionPeriodDays,
            bid_opening_at: iso(tender.bidOpeningAt),
            summary: tender.summary,
            eligibility: tender.eligibility,
            notable_points: tender.notablePoints,
            other_facts: tender.otherFacts,
            low_confidence_fields: tender.lowConfidenceFields,
            documents: tender.documents,
            sources: tender.sources,
            amendments: tender.amendments.map(({ at, change }) => ({ at: toIsoUtc(at), change })),
            saved: state.saved,
            feedback: state.feedback,
          } satisfies TenderBody),
        next,
      );
    },
  );

  for (const [method, saved] of [
    ['put', true],
    ['delete', false],
  ] as const) {
    router[method](
      '/tenders/:id/save',
      auth,
      validate({ params: tenderParamsSchema }),
      async (req, res, next) => {
        const { id } = req.params as unknown as TenderParams;
        const result = await service.setSaved(userId(res), id, saved);
        result.match(() => res.status(204).end(), next);
      },
    );
  }

  router.post(
    '/feedback',
    auth,
    createRateLimit({
      windowMs: 60_000,
      limit: 60,
      key: (req: Request) => String(req.res ? userId(req.res) : 0),
    }),
    validate({ body: feedbackSchema }),
    async (req, res, next) => {
      const { tender_id, relevant, reason } = req.body as FeedbackInput;
      const result = await service.giveFeedback(
        { userId: userId(res), tenderId: tender_id, relevant, channel: 'web' },
        reason ?? null,
      );
      result.match(
        ({ recordedAt }) =>
          res.status(201).json({
            tender_id,
            relevant,
            recorded_at: toIsoUtc(recordedAt),
          } satisfies FeedbackResult),
        next,
      );
    },
  );

  router.post('/me/feedback/reset', auth, async (_req, res, next) => {
    const result = await service.resetFeedback(userId(res));
    result.match(() => res.status(204).end(), next);
  });

  router.get(
    '/f/:token',
    validate({ params: feedbackLinkParamsSchema }),
    async (req, res, next) => {
      const { token } = req.params as FeedbackLinkParams;
      const result = await service.readFeedbackLink(token);
      result.match(
        ({ claim, title }) =>
          res.json({
            tender_id: claim.tenderId,
            title,
            relevant: claim.relevant,
          } satisfies FeedbackLinkInfo),
        next,
      );
    },
  );

  router.post(
    '/f/:token',
    validate({ params: feedbackLinkParamsSchema, body: feedbackLinkSchema }),
    async (req, res, next) => {
      const { token } = req.params as FeedbackLinkParams;
      const { reason } = req.body as FeedbackLinkInput;
      const result = await service.answerFeedbackLink(token, reason ?? null);
      result.match(
        ({ tenderId, relevant }) =>
          res.json({
            message: relevant
              ? 'Thanks, you will see more tenders like this.'
              : 'Thanks, you will see fewer tenders like this.',
            tender_id: tenderId,
          } satisfies FeedbackLinkResult),
        next,
      );
    },
  );

  return router;
}

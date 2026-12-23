import { Router } from 'express';
import type { Response } from 'express';

import { requireAuth } from '../../shared/middleware/auth';
import { createRateLimit } from '../../shared/middleware/rate-limit';
import { validate } from '../../shared/middleware/validate-request';
import { toIsoUtc } from '../../shared/utils/time';
import {
  businessProfileSchema,
  feedbackSchema,
  recommendationsQuerySchema,
  tenderIdParamsSchema,
} from './matcher.schemas';
import type {
  BusinessProfileInput,
  FeedbackInput,
  RecommendationsQuery,
  TenderIdParams,
} from './matcher.schemas';
import type { MatcherService, Recommendation } from './matcher.service';

type Profile = Parameters<typeof profileBody>[0];

const profileBody = (profile: {
  description: string;
  states: string[];
  minValue: number | null;
  maxValue: number | null;
  types: string[];
  updatedAt: Date;
}) => ({
  description: profile.description,
  states: profile.states,
  min_value: profile.minValue,
  max_value: profile.maxValue,
  types: profile.types,
  updated_at: toIsoUtc(profile.updatedAt),
});

const recommendationBody = ({ tender, score, reasons, saved }: Recommendation) => ({
  tender_id: tender.id,
  title: tender.title,
  department: tender.organisation,
  state: tender.state,
  value: tender.valueInr,
  closing_at: tender.closingAt ? toIsoUtc(tender.closingAt) : null,
  status: tender.status,
  score,
  reasons,
  saved,
});

/** The signed-in user; requireAuth has run before every handler that calls this. */
const userId = (res: Response): number => res.locals.user?.id ?? 0;

export type MatcherRouterDeps = { service: MatcherService; jwtSecret: string };

/** Business profile, recommendations, saved tenders and feedback (api-contracts.md). */
export function createMatcherRouter({ service, jwtSecret }: MatcherRouterDeps): Router {
  const router = Router();
  const auth = requireAuth(jwtSecret);

  router.get('/me/business_profile', auth, async (_req, res, next) => {
    const result = await service.getProfile(userId(res));
    result.match((profile: Profile) => res.json(profileBody(profile)), next);
  });

  router.put(
    '/me/business_profile',
    auth,
    validate({ body: businessProfileSchema }),
    async (req, res, next) => {
      const result = await service.saveProfile(userId(res), req.body as BusinessProfileInput);
      result.match((profile: Profile) => res.json(profileBody(profile)), next);
    },
  );

  router.get(
    '/recommendations',
    auth,
    validate({ query: recommendationsQuerySchema }),
    async (req, res, next) => {
      const query = req.query as unknown as RecommendationsQuery;
      const result = await service.recommend(userId(res), query);
      result.match(
        ({ items, nextCursor }) =>
          res.json({ items: items.map(recommendationBody), next_cursor: nextCursor }),
        next,
      );
    },
  );

  const setSaved =
    (saved: boolean) => async (id: number, res: Response, next: (e: unknown) => void) => {
      const result = await service.setSaved(userId(res), id, saved);
      result.match(() => res.status(204).end(), next);
    };
  router.put(
    '/tenders/:id/save',
    auth,
    validate({ params: tenderIdParamsSchema }),
    (req, res, next) => setSaved(true)((req.params as unknown as TenderIdParams).id, res, next),
  );
  router.delete(
    '/tenders/:id/save',
    auth,
    validate({ params: tenderIdParamsSchema }),
    (req, res, next) => setSaved(false)((req.params as unknown as TenderIdParams).id, res, next),
  );

  router.post(
    '/feedback',
    auth,
    createRateLimit({ windowMs: 60_000, limit: 60 }),
    validate({ body: feedbackSchema }),
    async (req, res, next) => {
      const input = req.body as FeedbackInput;
      const result = await service.giveFeedback(userId(res), input);
      result.match(
        (at) =>
          res.status(201).json({
            tender_id: input.tender_id,
            relevant: input.relevant,
            recorded_at: toIsoUtc(at),
          }),
        next,
      );
    },
  );

  router.post('/me/feedback/reset', auth, async (_req, res, next) => {
    const result = await service.resetFeedback(userId(res));
    result.match(() => res.status(204).end(), next);
  });

  return router;
}

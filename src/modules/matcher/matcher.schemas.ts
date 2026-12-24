import { z } from 'zod';

// Messages are the ones in api-contracts.md. Changing a schema changes the API.

const LIMIT_MESSAGE = 'limit must be between 1 and 50.';
const ID_MESSAGE = 'Id must be a positive whole number.';
const MIN_DESCRIPTION = 'Write at least 50 characters about your business.';
const VALUE_MESSAGE = 'Enter an amount in rupees, 0 or more.';
const RANGE_MESSAGE = "Minimum value can't be more than maximum value.";
const STATE_MESSAGE = 'Pick at least one state.';

const amount = z.number({ error: VALUE_MESSAGE }).min(0, VALUE_MESSAGE).max(1e13, VALUE_MESSAGE);
const stateCode = z.string({ error: STATE_MESSAGE }).regex(/^[A-Z]{2}$/, STATE_MESSAGE);
const id = z.coerce
  .number({ error: ID_MESSAGE })
  .int(ID_MESSAGE)
  .positive(ID_MESSAGE)
  .max(Number.MAX_SAFE_INTEGER, ID_MESSAGE);

export const businessProfileSchema = z
  .object({
    description: z
      .string({ error: MIN_DESCRIPTION })
      .trim()
      .min(50, MIN_DESCRIPTION)
      .max(1000, 'Write at most 1000 characters about your business.'),
    states: z
      .array(stateCode, { error: STATE_MESSAGE })
      .min(1, STATE_MESSAGE)
      .transform((states) => [...new Set(states)]),
    min_value: amount.nullish(),
    max_value: amount.nullish(),
    types: z
      .array(z.enum(['tender', 'grant', 'auction', 'rfp'], { error: 'Pick a type from the list.' }))
      .min(1, 'Pick at least one type.')
      .transform((types) => [...new Set(types)])
      .default(['tender']),
  })
  .refine(({ min_value, max_value }) => (min_value ?? 0) <= (max_value ?? Infinity), {
    message: RANGE_MESSAGE,
    path: ['min_value'],
  });

const DAYS_MESSAGE = 'closing_within_days must be between 1 and 365.';
const queryAmount = z.coerce.number({ error: VALUE_MESSAGE }).min(0, VALUE_MESSAGE);

export const recommendationsQuerySchema = z.object({
  limit: z.coerce
    .number({ error: LIMIT_MESSAGE })
    .int(LIMIT_MESSAGE)
    .min(1, LIMIT_MESSAGE)
    .max(50, LIMIT_MESSAGE)
    .default(20),
  cursor: z.string().min(1).max(200).optional(),
  state: stateCode.optional(),
  min_value: queryAmount.optional(),
  max_value: queryAmount.optional(),
  closing_within_days: z.coerce
    .number({ error: DAYS_MESSAGE })
    .int(DAYS_MESSAGE)
    .min(1, DAYS_MESSAGE)
    .max(365, DAYS_MESSAGE)
    .optional(),
  saved: z
    .enum(['true', 'false'], { error: 'saved must be true or false.' })
    .default('false')
    .transform((value) => value === 'true'),
});

export const tenderParamsSchema = z.object({ id });

const reason = z.enum(['wrong_area', 'wrong_work', 'too_big', 'too_small', 'other'], {
  error: 'reason must be one of wrong_area, wrong_work, too_big, too_small, other.',
});

export const feedbackSchema = z.object({
  tender_id: z
    .number({ error: ID_MESSAGE })
    .int(ID_MESSAGE)
    .positive(ID_MESSAGE)
    .max(Number.MAX_SAFE_INTEGER, ID_MESSAGE),
  relevant: z.boolean({ error: 'relevant must be true or false.' }),
  reason: reason.nullish(),
});

export const feedbackLinkParamsSchema = z.object({ token: z.string().max(500) });
export const feedbackLinkSchema = z.object({ reason: reason.nullish() });

export type BusinessProfileInput = z.infer<typeof businessProfileSchema>;
export type RecommendationsQuery = z.infer<typeof recommendationsQuerySchema>;
export type TenderParams = z.infer<typeof tenderParamsSchema>;
export type FeedbackInput = z.infer<typeof feedbackSchema>;
export type FeedbackLinkParams = z.infer<typeof feedbackLinkParamsSchema>;
export type FeedbackLinkInput = z.infer<typeof feedbackLinkSchema>;

// Response bodies. The router's bodies are checked against these types.

const nullableTime = z.iso.datetime().nullable();
const count = z.number().int();
const reasonName = z.enum(reason.options).meta({ id: 'FeedbackReason' });
const answer = z
  .object({ relevant: z.boolean(), reason: reasonName.nullable() })
  .meta({ id: 'FeedbackAnswer' });
const tenderStatus = z
  .enum(['received', 'open', 'amended', 'closed', 'cancelled', 'awarded', 'failed'])
  .meta({ id: 'TenderStatus' });
const protection = z
  .enum(['readable', 'protected', 'password_supplied', 'login_required', 'failed'])
  .meta({ id: 'DocumentProtection' });

export const businessProfileResultSchema = z
  .object({
    description: z.string(),
    states: z.array(z.string()),
    min_value: z.number().nullable(),
    max_value: z.number().nullable(),
    types: z.array(z.enum(['tender', 'grant', 'auction', 'rfp']).meta({ id: 'OpportunityType' })),
    updated_at: z.iso.datetime(),
  })
  .meta({ id: 'BusinessProfile' });

export const recommendationSchema = z
  .object({
    tender_id: count,
    title: z.string(),
    department: z.string(),
    state: z.string().nullable(),
    value: z.number().nullable(),
    closing_at: nullableTime,
    status: tenderStatus,
    score: z.number().describe('0 to 1, best first.'),
    reasons: z.array(z.string()),
    documents_locked: z.boolean(),
    saved: z.boolean(),
    feedback: answer.nullable(),
  })
  .meta({ id: 'Recommendation' });
export const recommendationsPageSchema = z
  .object({ items: z.array(recommendationSchema), next_cursor: z.string().nullable() })
  .meta({ id: 'RecommendationsPage' });

const page = count.nullable();
export const tenderSchema = z
  .object({
    id: count,
    title: z.string(),
    nit_number: z.string().nullable(),
    department: z.string(),
    state: z.string().nullable(),
    value: z.number().nullable(),
    emd: z.number().nullable(),
    published_at: nullableTime,
    closing_at: nullableTime,
    status: tenderStatus,
    tender_fee: z.number().nullable(),
    completion_period_days: z.number().nullable(),
    bid_opening_at: nullableTime,
    summary: z.string().nullable(),
    eligibility: z.array(z.string()),
    notable_points: z.array(z.object({ title: z.string(), detail: z.string(), page })),
    other_facts: z.array(z.object({ label: z.string(), value: z.string(), page })),
    low_confidence_fields: z
      .array(z.string())
      .describe('Fields the AI was less than 70 percent sure of.'),
    documents: z.array(z.object({ name: z.string(), url: z.string(), protection })),
    sources: z.array(z.object({ portal: z.string(), url: z.string() })),
    amendments: z.array(z.object({ at: z.iso.datetime(), change: z.string() })),
    saved: z.boolean(),
    feedback: answer.nullable(),
  })
  .meta({ id: 'Tender' });

export const feedbackResultSchema = z
  .object({ tender_id: count, relevant: z.boolean(), recorded_at: z.iso.datetime() })
  .meta({ id: 'FeedbackResult' });
export const feedbackLinkInfoSchema = z
  .object({ tender_id: count, title: z.string(), relevant: z.boolean() })
  .meta({ id: 'FeedbackLinkInfo' });
export const feedbackLinkResultSchema = z
  .object({ message: z.string(), tender_id: count })
  .meta({ id: 'FeedbackLinkResult' });

export type BusinessProfileBody = z.infer<typeof businessProfileResultSchema>;
export type RecommendationBody = z.infer<typeof recommendationSchema>;
export type RecommendationsPageBody = z.infer<typeof recommendationsPageSchema>;
export type TenderBody = z.infer<typeof tenderSchema>;
export type FeedbackResult = z.infer<typeof feedbackResultSchema>;
export type FeedbackLinkInfo = z.infer<typeof feedbackLinkInfoSchema>;
export type FeedbackLinkResult = z.infer<typeof feedbackLinkResultSchema>;

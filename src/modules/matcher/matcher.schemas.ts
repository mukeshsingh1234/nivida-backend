import { z } from 'zod';

// Messages are the ones in api-contracts.md. Changing a schema changes the API.
const VALUE_MESSAGE = 'Enter an amount in rupees.';
const RANGE_MESSAGE = "Minimum value can't be more than maximum value.";
const LIMIT_MESSAGE = 'limit must be between 1 and 50.';
const TENDER_ID_MESSAGE = 'Tender id must be a positive whole number.';
const RELEVANT_MESSAGE = 'relevant must be true or false.';

const stateCode = z.string().regex(/^[A-Z]{2}$/, 'Choose a state from the list.');
const amount = z.number({ error: VALUE_MESSAGE }).min(0, VALUE_MESSAGE).max(1e13, VALUE_MESSAGE);
const tenderId = z.coerce
  .number({ error: TENDER_ID_MESSAGE })
  .int(TENDER_ID_MESSAGE)
  .positive(TENDER_ID_MESSAGE);

export const businessProfileSchema = z
  .object({
    description: z
      .string({ error: 'Write at least 50 characters about your business.' })
      .trim()
      .min(50, 'Write at least 50 characters about your business.')
      .max(1000, 'Write at most 1000 characters about your business.'),
    states: z
      .array(stateCode, { error: 'Choose at least one state.' })
      .min(1, 'Choose at least one state.')
      .transform((codes) => [...new Set(codes)]),
    min_value: amount.nullish(),
    max_value: amount.nullish(),
    types: z
      .array(z.enum(['tender', 'grant', 'auction', 'rfp']), { error: 'Choose at least one type.' })
      .min(1, 'Choose at least one type.')
      .transform((types) => [...new Set(types)]),
  })
  .refine(({ min_value, max_value }) => (min_value ?? 0) <= (max_value ?? Infinity), {
    path: ['min_value'],
    message: RANGE_MESSAGE,
  });

const queryAmount = z.coerce.number({ error: VALUE_MESSAGE }).pipe(amount).optional();

export const recommendationsQuerySchema = z.object({
  limit: z.coerce
    .number({ error: LIMIT_MESSAGE })
    .int(LIMIT_MESSAGE)
    .min(1, LIMIT_MESSAGE)
    .max(50, LIMIT_MESSAGE)
    .default(20),
  cursor: z
    .string()
    .transform((value, context) => {
      const [score, id] = Buffer.from(value, 'base64url').toString().split(':').map(Number);
      if (Number.isFinite(score) && Number.isInteger(id)) return { score: score!, id: id! };
      context.addIssue({ code: 'custom', message: 'cursor is not valid.' });
      return z.NEVER;
    })
    .optional(),
  state: stateCode.optional(),
  min_value: queryAmount,
  max_value: queryAmount,
  closing_within_days: z.coerce
    .number({ error: 'closing_within_days must be between 1 and 365.' })
    .int('closing_within_days must be between 1 and 365.')
    .min(1, 'closing_within_days must be between 1 and 365.')
    .max(365, 'closing_within_days must be between 1 and 365.')
    .optional(),
});

export const tenderIdParamsSchema = z.object({ id: tenderId });

export const feedbackSchema = z.object({
  tender_id: z
    .number({ error: TENDER_ID_MESSAGE })
    .int(TENDER_ID_MESSAGE)
    .positive(TENDER_ID_MESSAGE),
  relevant: z.boolean({ error: RELEVANT_MESSAGE }),
  reason: z.enum(['wrong_area', 'wrong_work', 'too_big', 'too_small', 'other']).optional(),
});

export type BusinessProfileInput = z.infer<typeof businessProfileSchema>;
export type RecommendationsQuery = z.infer<typeof recommendationsQuerySchema>;
export type TenderIdParams = z.infer<typeof tenderIdParamsSchema>;
export type FeedbackInput = z.infer<typeof feedbackSchema>;

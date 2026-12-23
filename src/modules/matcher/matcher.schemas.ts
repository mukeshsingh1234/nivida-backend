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

import { z } from 'zod';

/** architecture.md, AI Extraction Model. Raise it when a field is added or changes meaning. */
export const AI_SCHEMA_VERSION = 2;

// A value that does not fit becomes null (or is dropped from its list): never an error, never a
// guess. Length limits cut instead, so a long answer is not lost.
const text = (max = 500) => z.string().overwrite((value) => value.slice(0, max));
const orNull = <T extends z.ZodType>(type: T) => type.nullable().catch(null);
const list = <T extends z.ZodType>(item: T) => z.array(orNull(item)).catch([]);
const amount = z.number().refine((value) => value >= 0);
const percent = z.number().refine((value) => value >= 0 && value <= 100);
const page = orNull(z.number().refine((value) => Number.isInteger(value) && value > 0));
const dateTime = orNull(z.string().describe('ISO date-time; add +05:30 for Indian time'));

function group<T extends z.ZodRawShape>(shape: T) {
  const object = z.object(shape);
  return object.catch(() => object.parse({}));
}

const groups = {
  identity: group({
    nit_number: orNull(text()),
    department: orNull(text()),
    division: orNull(text()),
    tender_type: orNull(z.enum(['open', 'limited', 'single', 'global'])),
    bid_system: orNull(z.enum(['single_cover', 'two_cover', 'three_cover'])),
    contract_type: orNull(
      z.enum(['item_rate', 'percentage_rate', 'lump_sum', 'epc', 'rate_contract']),
    ),
  }),
  work: group({
    work_description: orNull(text().describe('One sentence in simple English')),
    work_type: orNull(z.enum(['works', 'goods', 'services', 'consultancy'])),
    category: orNull(text(100).describe('For example road, building, water supply, IT hardware')),
    keywords: list(text(60)).describe('3 to 8 terms that describe the work'),
    scope_items: list(z.object({ item: text(300), quantity: orNull(text(100)) })),
    completion_period_days: orNull(amount),
    locations: list(
      z.object({
        state: text(60),
        district: orNull(text(60)),
        block: orNull(text(60)),
        village: orNull(text(60)),
        site_text: orNull(text()),
      }),
    ).describe('One entry per site'),
  }),
  money: group({
    estimated_value_inr: orNull(amount).describe('Rupees; 1 lakh is 100000, 1 crore 10000000'),
    emd_inr: orNull(amount),
    emd_exemption: orNull(text()),
    tender_fee_inr: orNull(amount),
    performance_security_percent: orNull(percent),
    payment_terms: orNull(text()),
    price_variation: orNull(z.boolean()),
    mobilisation_advance_percent: orNull(percent),
  }),
  eligibility: group({
    registration_class: orNull(text()),
    min_turnover_inr: orNull(amount),
    turnover_years: orNull(amount),
    experience_years: orNull(amount),
    similar_work: orNull(text()),
    required_certificates: list(text(200)),
    jv_allowed: orNull(z.boolean()),
    local_preference: orNull(text()),
    mse_relaxation: orNull(text()),
  }),
  dates: group({
    published_at: dateTime,
    document_download_end: dateTime,
    pre_bid_meeting: dateTime,
    site_visit: dateTime,
    bid_submission_end: dateTime,
    bid_opening: dateTime,
    financial_bid_opening: dateTime,
  }),
  submission: group({
    mode: orNull(z.enum(['online', 'offline', 'both'])),
    physical_documents_by: dateTime,
    documents_to_submit: list(text(200)),
  }),
  contact: group({
    officer: orNull(text(200)),
    phone: orNull(text(100)),
    email: orNull(text(200)),
    address: orNull(text()),
  }),
};

export const aiAnswerSchema = z.object({
  ...groups,
  summary: orNull(text(1500).describe('3 to 4 lines in simple English')),
  notable_points: list(z.object({ title: text(), detail: text(), source_quote: text(1000), page })),
  other_facts: list(z.object({ label: text(100), value: text(), page })),
  evidence: list(
    z.object({
      field: z.string().describe('Field path, for example money.emd_inr'),
      confidence: z.number().refine((value) => value >= 0 && value <= 1),
      page,
    }),
  ).describe('One entry for every field that is not null; confidence is 0 to 1'),
});

export type AiAnswer = z.infer<typeof aiAnswerSchema>;

/** Every field path that evidence may name. */
export const FIELD_PATHS: ReadonlySet<string> = new Set(
  Object.entries(groups).flatMap(([name, type]) =>
    Object.keys(type.def.innerType.shape).map((field) => `${name}.${field}`),
  ),
);

/** The JSON Schema for the AI provider: every key required, no other keys, no defaults. */
export const aiAnswerJsonSchema: Record<string, unknown> = z.toJSONSchema(aiAnswerSchema, {
  override: ({ jsonSchema }) => {
    delete jsonSchema.default;
  },
});

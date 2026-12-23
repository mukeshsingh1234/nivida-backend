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

type FieldKind = { type: 'string' | 'number' | 'boolean'; options?: string[]; hint?: string };

/** Every field that holds one value, by path. Lists have their own place in the answer. */
const SINGLE_FIELDS = new Map<string, FieldKind>(
  Object.entries(groups).flatMap(([name, type]) =>
    Object.entries(type.def.innerType.shape).flatMap(([field, fieldType]) => {
      const schema = z.toJSONSchema(fieldType);
      if (schema.type === 'array') return [];
      // zod writes a nullable type as anyOf, or as a list of types.
      const value = schema.anyOf?.find((option) => option.type !== 'null') ?? schema;
      const kind = ([value.type].flat() as string[]).find((name) => name !== 'null');
      const hint = schema.description ?? value.description;
      return [
        [
          `${name}.${field}`,
          {
            type: kind as FieldKind['type'],
            ...(value.enum ? { options: value.enum as string[] } : {}),
            ...(hint ? { hint } : {}),
          },
        ] as const,
      ];
    }),
  ),
);

export const FIELD_PATHS: ReadonlySet<string> = new Set(SINGLE_FIELDS.keys());

/** One line per field for the prompt. */
export const FIELD_GUIDE = [...SINGLE_FIELDS]
  .map(([path, { type, options, hint }]) => {
    const kind = options ? options.join(' | ') : type === 'boolean' ? 'true | false' : type;
    return `- ${path}: ${kind}${hint ? ` (${hint})` : ''}`;
  })
  .join('\n');

/**
 * What the AI is asked to return. It lists only the fields it found, because providers limit how
 * many values of a schema may be null (Claude Haiku 5.5: 16, and the model has about 40).
 */
const providerAnswerSchema = z.object({
  fields: z.array(
    z.object({
      field: z.enum([...SINGLE_FIELDS.keys()]),
      value: z.string(),
      confidence: z.number().describe('0 to 1'),
      page: z.number().describe('Page number; 0 when not known'),
    }),
  ),
  keywords: z.array(z.string()).describe('3 to 8 terms that describe the work'),
  scope_items: z.array(z.object({ item: z.string(), quantity: z.string() })),
  locations: z
    .array(
      z.object({
        state: z.string(),
        district: z.string(),
        block: z.string(),
        village: z.string(),
        site_text: z.string(),
      }),
    )
    .describe('One entry per site'),
  required_certificates: z.array(z.string()),
  documents_to_submit: z.array(z.string()),
  notable_points: z.array(
    z.object({ title: z.string(), detail: z.string(), source_quote: z.string() }),
  ),
  other_facts: z.array(z.object({ label: z.string(), value: z.string(), page: z.number() })),
  summary: z.string().describe('3 to 4 lines in simple English'),
});

export const aiAnswerJsonSchema: Record<string, unknown> = z.toJSONSchema(providerAnswerSchema);

/** Puts the provider's answer in the shape of aiAnswerSchema, which then checks every value. */
export function fromProvider(json: unknown): Record<string, unknown> {
  const raw = isObject(json) ? json : {};
  const values: Record<string, Record<string, unknown>> = {};
  const evidence: unknown[] = [];
  for (const entry of Array.isArray(raw.fields) ? (raw.fields as unknown[]) : []) {
    if (!isObject(entry) || typeof entry.field !== 'string') continue;
    const kind = SINGLE_FIELDS.get(entry.field);
    const [name, field] = entry.field.split('.') as [string, string];
    if (!kind || values[name]?.[field] !== undefined) continue;
    (values[name] ??= {})[field] = toKind(entry.value, kind);
    evidence.push(entry);
  }
  return {
    ...values,
    work: {
      ...values.work,
      keywords: raw.keywords,
      scope_items: raw.scope_items,
      locations: raw.locations,
    },
    eligibility: { ...values.eligibility, required_certificates: raw.required_certificates },
    submission: { ...values.submission, documents_to_submit: raw.documents_to_submit },
    summary: raw.summary,
    notable_points: raw.notable_points,
    other_facts: raw.other_facts,
    evidence,
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function toKind(value: unknown, { type, options }: FieldKind): unknown {
  if (typeof value !== 'string') return value;
  const plain = value.trim().toLowerCase();
  if (options) return plain; // providers may change the capitals of a fixed value
  if (type === 'boolean') return plain === 'true' ? true : plain === 'false' ? false : null;
  if (type === 'number') {
    const digits = plain.replace(/^(rs\.?|inr|₹)\s*/, '').replaceAll(',', '');
    return /^\d+(\.\d+)?$/.test(digits) ? Number(digits) : null;
  }
  return value;
}

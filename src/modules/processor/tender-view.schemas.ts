import { z } from 'zod';

import { toIsoUtc } from '../../shared/utils/time';

// Reads tender_ai.fields_json, also of older schema versions: anything missing is null or empty.
const text = z.string().nullable().catch(null);
const number = z.number().nullable().catch(null);
const page = number;
const part = <T extends z.ZodRawShape>(shape: T) => {
  const object = z.object(shape);
  return object.catch(() => object.parse({}));
};

const fieldsSchema = part({
  identity: part({ nit_number: text }),
  work: part({ completion_period_days: number }),
  money: part({ tender_fee_inr: number }),
  dates: part({ bid_opening: text }),
  eligibility: part({
    registration_class: text,
    min_turnover_inr: number,
    turnover_years: number,
    experience_years: number,
    similar_work: text,
    required_certificates: z.array(z.string()).catch([]),
  }),
  notable_points: z.array(z.object({ title: z.string(), detail: z.string(), page })).catch([]),
  other_facts: z.array(z.object({ label: z.string(), value: z.string(), page })).catch([]),
  confidence: z.record(z.string(), z.number()).catch({}),
});

/** The API's name of an AI field that the response shows. */
const API_NAMES: Record<string, string> = {
  'identity.nit_number': 'nit_number',
  'money.estimated_value_inr': 'value',
  'money.emd_inr': 'emd',
  'money.tender_fee_inr': 'tender_fee',
  'dates.published_at': 'published_at',
  'dates.bid_submission_end': 'closing_at',
  'dates.bid_opening': 'bid_opening_at',
  'work.completion_period_days': 'completion_period_days',
};
const SURE_ENOUGH = 0.7;

type TenderView = {
  id: number;
  title: string;
  organisation: string;
  state: string | null;
  valueInr: number | null;
  emdInr: number | null;
  publishedAt: Date | null;
  closingAt: Date | null;
  status: string;
  summary: string | null;
  fields: Record<string, unknown> | null;
  documents: { url: string; protection: string }[];
  sources: { portal: string; url: string }[];
  amendments: { at: Date; changes: { text: string }[] }[];
};

const iso = (date: Date | null) => (date ? toIsoUtc(date) : null);
const rupees = (value: number) => `Rs ${value.toLocaleString('en-IN')}`;
const years = (value: number) => (value === 1 ? '1 year' : `${value} years`);

/** The response of GET /tenders/{id} (api-contracts.md). */
export function tenderBody(tender: TenderView) {
  const fields = fieldsSchema.parse(tender.fields ?? {});
  const { eligibility } = fields;
  const opening = fields.dates.bid_opening ? new Date(fields.dates.bid_opening) : null;
  return {
    id: tender.id,
    title: tender.title,
    nit_number: fields.identity.nit_number,
    department: tender.organisation,
    state: tender.state,
    value: tender.valueInr,
    emd: tender.emdInr,
    tender_fee: fields.money.tender_fee_inr,
    published_at: iso(tender.publishedAt),
    closing_at: iso(tender.closingAt),
    bid_opening_at: opening && !Number.isNaN(opening.getTime()) ? toIsoUtc(opening) : null,
    completion_period_days: fields.work.completion_period_days,
    status: tender.status,
    summary: tender.summary,
    eligibility: [
      eligibility.registration_class,
      eligibility.min_turnover_inr === null
        ? null
        : `Turnover of at least ${rupees(eligibility.min_turnover_inr)}` +
          (eligibility.turnover_years ? ` over ${years(eligibility.turnover_years)}` : ''),
      eligibility.experience_years === null
        ? null
        : `${years(eligibility.experience_years)} of experience`,
      eligibility.similar_work,
      ...eligibility.required_certificates,
    ].filter((line) => line !== null && line !== ''),
    notable_points: fields.notable_points,
    other_facts: fields.other_facts,
    low_confidence_fields: Object.entries(fields.confidence)
      .filter(([path, sure]) => sure < SURE_ENOUGH && API_NAMES[path])
      .map(([path]) => API_NAMES[path]),
    documents: tender.documents.map(({ url, protection }, index) => ({
      name: documentName(url, index),
      url,
      protection,
    })),
    sources: tender.sources,
    amendments: tender.amendments.map(({ at, changes }) => ({
      at: toIsoUtc(at),
      change: changes.map((change) => change.text).join(', ') || 'details changed',
    })),
  };
}

/** The file name in the URL, when it has one. */
function documentName(url: string, index: number): string {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
    if (/\.[a-z0-9]{2,5}$/i.test(last)) return last;
  } catch {
    // not a proper URL
  }
  return `Document ${index + 1}`;
}

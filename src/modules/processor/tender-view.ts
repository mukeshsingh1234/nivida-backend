import { basename } from 'node:path';

import type { ProtectionStatus } from './processor.types';
import { aiAnswerSchema } from './stages/ai-schema';
import type { AiAnswer } from './stages/ai-schema';
import type { TenderStatus } from './tender-status';

/** A tender as other modules see it in lists. Received and failed tenders are never shown. */
export type TenderView = {
  id: number;
  type: 'tender' | 'grant' | 'auction' | 'rfp';
  status: TenderStatus;
  title: string;
  department: string;
  state: string | null;
  district: string | null;
  value: number | null;
  closingAt: Date | null;
  openedAt: Date;
  documentsLocked: boolean;
  category: string | null;
  keywords: string[];
  workDescription: string | null;
};

/** What a new version of a tender changed. */
export type TenderVersionChange = { at: Date; change: string };

/** Everything the tender page shows. */
export type TenderDetail = Omit<TenderView, 'category' | 'keywords' | 'workDescription'> & {
  nitNumber: string | null;
  emd: number | null;
  tenderFee: number | null;
  publishedAt: Date | null;
  bidOpeningAt: Date | null;
  completionPeriodDays: number | null;
  summary: string | null;
  eligibility: string[];
  notablePoints: { title: string; detail: string; page: number | null }[];
  otherFacts: { label: string; value: string; page: number | null }[];
  lowConfidenceFields: string[];
  documents: { name: string; url: string; protection: ProtectionStatus }[];
  sources: { portal: string; url: string }[];
  amendments: TenderVersionChange[];
};

/** Below this the AI is not sure enough and the web app marks the field. */
const SURE = 0.7;

/** AI field paths and the name the API gives them. */
const API_FIELDS: Record<string, string> = {
  'identity.nit_number': 'nit_number',
  'money.estimated_value_inr': 'value',
  'money.emd_inr': 'emd',
  'money.tender_fee_inr': 'tender_fee',
  'work.completion_period_days': 'completion_period_days',
  'dates.published_at': 'published_at',
  'dates.bid_submission_end': 'closing_at',
  'dates.bid_opening': 'bid_opening_at',
};

const present = <T>(value: T | null | undefined): value is T =>
  value !== null && value !== undefined;

const rupees = (amount: number): string => `Rs ${amount.toLocaleString('en-IN')}`;
const years = (count: number): string => `${count} ${count === 1 ? 'year' : 'years'}`;

function eligibilityLines(eligibility: AiAnswer['eligibility']): string[] {
  const e = eligibility;
  return [
    e.registration_class && `Registration: ${e.registration_class}`,
    present(e.min_turnover_inr) &&
      `Turnover of at least ${rupees(e.min_turnover_inr)}${
        present(e.turnover_years) ? ` over ${years(e.turnover_years)}` : ''
      }`,
    present(e.experience_years) && `${years(e.experience_years)} of experience`,
    e.similar_work && `Similar work: ${e.similar_work}`,
    ...e.required_certificates.map((name) => name && `Certificate: ${name}`),
    e.jv_allowed === true && 'Joint ventures allowed',
    e.jv_allowed === false && 'Joint ventures not allowed',
    e.local_preference && `Local preference: ${e.local_preference}`,
    e.mse_relaxation && `Relaxation for small businesses: ${e.mse_relaxation}`,
  ].filter((line): line is string => !!line);
}

/** The part of the tender page that comes from the AI. The schema turns bad values into null. */
export function fromAi(fields: unknown) {
  const ai = aiAnswerSchema.parse(fields ?? {});
  const date = (value: string | null) => {
    const time = value ? Date.parse(value) : NaN;
    return Number.isNaN(time) ? null : new Date(time);
  };
  return {
    nitNumber: ai.identity.nit_number,
    tenderFee: ai.money.tender_fee_inr,
    bidOpeningAt: date(ai.dates.bid_opening),
    completionPeriodDays: ai.work.completion_period_days,
    eligibility: eligibilityLines(ai.eligibility),
    notablePoints: ai.notable_points
      .filter(present)
      .map(({ title, detail, page }) => ({ title, detail, page })),
    otherFacts: ai.other_facts.filter(present),
    lowConfidenceFields: [
      ...new Set(
        ai.evidence
          .filter(present)
          .filter(({ confidence }) => confidence < SURE)
          .map(({ field }) => API_FIELDS[field])
          .filter(present),
      ),
    ],
  };
}

/** The file name in a document link, for example NIT.pdf. */
export function documentName(url: string, position: number): string {
  try {
    const name = decodeURIComponent(basename(new URL(url).pathname));
    if (/\.\w{2,5}$/.test(name)) return name;
  } catch {
    // not a readable URL: use the number
  }
  return `Document ${position}`;
}

/** The host of a portal, for example uktenders.gov.in. */
export function portalName(url: string): string {
  return URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, '') : url;
}

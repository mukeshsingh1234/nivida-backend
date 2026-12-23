import type { LlmAnswer, LlmClient, LlmError } from '../../../shared/ai/llm.client';
import { err, ok } from '../../../shared/utils/result';
import type { Result } from '../../../shared/utils/result';
import type { TenderAi } from '../processor.types';
import { buildPrompt, SYSTEM_PROMPT } from './ai-prompt';
import type { AiInput } from './ai-prompt';
import { AI_SCHEMA_VERSION, aiAnswerJsonSchema, aiAnswerSchema, fromProvider } from './ai-schema';
import type { AiAnswer } from './ai-schema';
import { PAGE_BREAK } from './extract-text';
import { parsePortalDate, stateOf } from './normalize';

const MAX_POINTS = 5;
const MAX_POINT_TITLE = 60;
const MAX_POINT_DETAIL = 200;
/** A shorter quote is in nearly every document, so it proves nothing. */
const MIN_QUOTE_CHARS = 12;
/** Points about these repeat a schema field (architecture.md, Notable points). */
const REPEATS_A_FIELD =
  /^(the )?(estimated |tender |contract )?(value|cost)\b|\bemd\b|earnest money|closing date|last date|submission (date|deadline)/i;

export type AiExtraction = {
  ai: TenderAi;
  usage: Pick<LlmAnswer, 'inputTokens' | 'outputTokens'>;
  pagesLeftOut: number;
  pointsDropped: number;
};

/** Stage 6 (processor.md): the AI reads the tender, and its answer is checked before it is used. */
export async function aiExtract(
  llm: LlmClient,
  input: AiInput,
): Promise<Result<AiExtraction, LlmError>> {
  const { prompt, pagesLeftOut } = buildPrompt(input);
  const answer = await llm.completeJson({
    system: SYSTEM_PROMPT,
    prompt,
    schema: aiAnswerJsonSchema,
  });
  if (answer.isErr()) return err(answer.error);
  const { json, model, inputTokens, outputTokens } = answer.value;
  const { ai, pointsDropped } = checkAnswer(fromProvider(json), input);
  return ok({
    ai: { ...ai, model },
    usage: { inputTokens, outputTokens },
    pagesLeftOut,
    pointsDropped,
  });
}

/** Turns an answer in the shape of aiAnswerSchema into what is stored. Anything that does not fit is left out. */
export function checkAnswer(
  json: unknown,
  input: Pick<AiInput, 'texts' | 'documentsLocked'>,
): { ai: Omit<TenderAi, 'model'>; pointsDropped: number } {
  const cleaned = emptyToNull(json);
  const parsed = aiAnswerSchema.safeParse(cleaned);
  const answer = parsed.success ? parsed.data : aiAnswerSchema.parse({});
  const { summary, evidence, notable_points, other_facts, ...groups } = answer;

  const points = checkPoints(notable_points.filter(present), input.texts);
  const confidence: Record<string, number> = {};
  const sourcePages: Record<string, number> = {};
  for (const { field, confidence: sure, page } of evidence.filter(present)) {
    // Nothing is known about a value that did not pass the checks.
    if (valueAt(groups, field) === null) continue;
    confidence[field] = sure;
    if (page !== null) sourcePages[field] = page;
  }

  const fields = {
    schema_version: AI_SCHEMA_VERSION,
    ...withoutNullItems(groups),
    dates: isoDates(answer.dates),
    submission: {
      ...withoutNullItems(answer.submission),
      physical_documents_by: isoDate(answer.submission.physical_documents_by),
    },
    documents_locked: input.documentsLocked,
    notable_points: points,
    other_facts: other_facts.filter(present),
    confidence,
    source_pages: sourcePages,
  };

  const locations = answer.work.locations.filter(present);
  return {
    ai: {
      summary,
      fields,
      schemaVersion: AI_SCHEMA_VERSION,
      listing: {
        state: only(locations.map((location) => stateOf(location.state))),
        district: only(locations.map((location) => location.district)),
        valueInr: answer.money.estimated_value_inr,
        emdInr: answer.money.emd_inr,
        publishedAt: toDate(fields.dates.published_at),
        closingAt: toDate(fields.dates.bid_submission_end),
      },
    },
    pointsDropped: notable_points.length - points.length,
  };
}

type Point = NonNullable<AiAnswer['notable_points'][number]>;

/** Keeps points whose quote is really in a document; the page is the one the quote is on. */
function checkPoints(points: Point[], texts: string[]): Point[] {
  const pages = texts.flatMap((text) =>
    text.split(PAGE_BREAK).map((page, index) => ({ number: index + 1, text: squash(page) })),
  );
  const whole = texts.map((text) => squash(text));
  return points
    .flatMap((point) => {
      const quote = squash(point.source_quote);
      if (quote.length < MIN_QUOTE_CHARS || REPEATS_A_FIELD.test(point.title)) return [];
      const onPage = pages.find((page) => page.text.includes(quote));
      // A quote can run over a page break.
      if (!onPage && !whole.some((text) => text.includes(quote))) return [];
      return [
        {
          ...point,
          title: cut(point.title, MAX_POINT_TITLE),
          detail: cut(point.detail, MAX_POINT_DETAIL),
          page: onPage?.number ?? null,
        },
      ];
    })
    .slice(0, MAX_POINTS);
}

const present = <T>(value: T | null): value is T => value !== null;
const squash = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const cut = (text: string, max: number) =>
  text.length < max ? text : `${text.slice(0, max - 2).trimEnd()}…`;
const isoDate = (text: string | null) =>
  text === null ? null : (parsePortalDate(text)?.toISOString() ?? null);
const toDate = (iso: string | null) => (iso === null ? null : new Date(iso));

/** The value of a field path, or null when there is none. */
function valueAt(groups: Record<string, unknown>, path: string): unknown {
  const [name, field] = path.split('.') as [string, string?];
  const group = groups[name] as Record<string, unknown> | undefined;
  return (field === undefined ? undefined : group?.[field]) ?? null;
}

/** The one value all entries agree on; null when one is missing or they differ. */
function only(values: (string | null)[]): string | null {
  const distinct = new Set(values);
  return distinct.size === 1 ? [...distinct][0]! : null;
}

function isoDates(dates: AiAnswer['dates']): AiAnswer['dates'] {
  return Object.fromEntries(
    Object.entries(dates).map(([name, value]) => [name, isoDate(value)]),
  ) as AiAnswer['dates'];
}

/** Lists hold null where an item did not fit the schema. */
function withoutNullItems<T>(value: T): T {
  if (Array.isArray(value)) return value.filter(present).map(withoutNullItems) as T;
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [key, withoutNullItems<unknown>(inner)]),
  ) as T;
}

/** AI answers often hold "" or "N/A" where null is meant. NUL cannot be stored in PostgreSQL. */
function emptyToNull(value: unknown): unknown {
  if (typeof value === 'string') {
    const text = value.replaceAll('\0', '').trim();
    return /^(|null|n\/?a|nil|not (specified|mentioned|available|stated))$/i.test(text)
      ? null
      : text;
  }
  if (Array.isArray(value)) return value.map(emptyToNull);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, emptyToNull(inner)]));
}

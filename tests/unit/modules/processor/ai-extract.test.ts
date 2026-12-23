import { aiExtract, checkAnswer } from '../../../../src/modules/processor/stages/ai-extract';
import { buildPrompt } from '../../../../src/modules/processor/stages/ai-prompt';
import {
  aiAnswerJsonSchema,
  FIELD_GUIDE,
  FIELD_PATHS,
  fromProvider,
} from '../../../../src/modules/processor/stages/ai-schema';
import { LlmError } from '../../../../src/shared/ai/llm.client';
import type { LlmRequest } from '../../../../src/shared/ai/llm.client';
import { err, ok } from '../../../../src/shared/utils/result';

const texts = [
  'Notice inviting tender\nEMD Rs 49,000\fThe bidder shall visit the site\nbefore bidding.',
  'Work is allowed only from April\fto October in this area.',
];
const input = { texts, documentsLocked: false };
const point = (source_quote: string, title = 'Site visit') => ({
  title,
  detail: 'Visit the site first.',
  source_quote,
  page: 9,
});
type Fields = Record<string, Record<string, unknown>>;
const fieldsOf = (json: unknown) => checkAnswer(json, input).ai.fields as Fields;

describe('checkAnswer', () => {
  it('keeps what fits the schema and turns the rest into null', () => {
    const { ai } = checkAnswer(
      {
        identity: { nit_number: ' 12/2026 ', tender_type: 'secret', department: 'N/A' },
        work: {
          keywords: ['road', 7, ''],
          locations: [{ state: 'Uttarakhand', district: 'Dehradun' }],
          scope_items: 'none',
        },
        money: {
          estimated_value_inr: 2450000,
          emd_inr: '49,000',
          performance_security_percent: 300,
        },
        dates: { bid_submission_end: '30-12-2026 15:00', bid_opening: 'soon' },
        summary: 'Road work.',
        surprise: true,
      },
      input,
    );
    const fields = ai.fields as Fields;
    expect(fields.identity).toMatchObject({
      nit_number: '12/2026',
      tender_type: null,
      department: null,
      division: null,
    });
    expect(fields.work).toMatchObject({ keywords: ['road'], scope_items: [], category: null });
    expect(fields.money).toMatchObject({
      estimated_value_inr: 2450000,
      emd_inr: null,
      performance_security_percent: null,
    });
    expect(fields.dates).toMatchObject({
      bid_submission_end: '2026-12-30T09:30:00.000Z',
      bid_opening: null,
    });
    expect(fields).not.toHaveProperty('surprise');
    expect(ai.summary).toBe('Road work.');
    expect(ai.listing).toEqual({
      state: 'UK',
      district: 'Dehradun',
      valueInr: 2450000,
      emdInr: null,
      publishedAt: null,
      closingAt: new Date('2026-12-30T09:30:00Z'),
    });
  });

  it.each([null, 'text', [], { identity: 'x', work: null }])('%j gives an empty result', (json) => {
    const { ai } = checkAnswer(json, input);
    expect(ai.summary).toBeNull();
    expect(ai.fields).toMatchObject({ identity: { nit_number: null }, notable_points: [] });
  });

  it('gives no district or state when the sites differ', () => {
    const locations = [
      { state: 'Uttarakhand', district: 'Dehradun' },
      { state: 'Uttarakhand', district: 'Tehri' },
    ];
    const { listing } = checkAnswer({ work: { locations } }, input).ai;
    expect(listing).toMatchObject({ state: 'UK', district: null });
  });

  it('keeps only points whose quote is in a document, with the real page', () => {
    const { ai, pointsDropped } = checkAnswer(
      {
        notable_points: [
          point('the bidder shall VISIT the site before bidding'),
          point('allowed only from April to October'), // runs over a page break
          point('a penalty of 10 percent applies'), // not in the document
          point('the'), // proves nothing
          point('Notice inviting tender', 'EMD is Rs 49,000'), // repeats a field
        ],
      },
      input,
    );
    expect(ai.fields.notable_points).toMatchObject([{ page: 2 }, { page: null }]);
    expect(pointsDropped).toBe(3);
  });

  it('keeps 5 points and cuts long ones', () => {
    const long = { ...point('Notice inviting tender', 'x'.repeat(90)), detail: 'y'.repeat(400) };
    const points = checkAnswer({ notable_points: Array(7).fill(long) }, input).ai.fields
      .notable_points as { title: string; detail: string }[];
    expect(points).toHaveLength(5);
    expect(points[0]!.title.length).toBeLessThan(60);
    expect(points[0]!.detail.length).toBeLessThan(200);
  });

  it('turns evidence into confidence and pages of known fields', () => {
    const fields = fieldsOf({
      money: { emd_inr: 49000, tender_fee_inr: 500 },
      work: { category: 'road' },
      evidence: [
        { field: 'money.estimated_value_inr', confidence: 1, page: 1 }, // has no value
        { field: 'money.emd_inr', confidence: 0.9, page: 1 },
        { field: 'work.category', confidence: 0.4, page: null },
        { field: 'made.up', confidence: 1, page: 1 },
        { field: 'money.tender_fee_inr', confidence: 7, page: 1 },
      ],
    });
    expect(fields.confidence).toEqual({ 'money.emd_inr': 0.9, 'work.category': 0.4 });
    expect(fields.source_pages).toEqual({ 'money.emd_inr': 1 });
  });
});

describe('the provider answer', () => {
  it('has a schema that providers accept: all keys required, no others, nothing nullable', () => {
    const objects: Record<string, unknown>[] = [];
    const visit = (value: unknown): void => {
      if (typeof value !== 'object' || value === null) return;
      if ('type' in value) expect(typeof value.type).toBe('string');
      if ('properties' in value) objects.push(value);
      for (const key of ['default', 'anyOf', 'oneOf', 'minimum', 'maximum']) {
        expect(value).not.toHaveProperty(key);
      }
      Object.values(value).forEach(visit);
    };
    visit(aiAnswerJsonSchema);
    expect(objects).toHaveLength(6);
    for (const object of objects) {
      expect(object.additionalProperties).toBe(false);
      expect(object.required).toEqual(Object.keys(object.properties as object));
    }
  });

  it('knows every field with one value, and lists are not among them', () => {
    expect(FIELD_PATHS.size).toBe(39);
    expect(FIELD_PATHS.has('eligibility.min_turnover_inr')).toBe(true);
    expect(FIELD_PATHS.has('work.keywords')).toBe(false);
    expect(FIELD_GUIDE).toContain('- identity.tender_type: open | limited | single | global');
    expect(FIELD_GUIDE).toContain('- money.price_variation: true | false');
    expect(FIELD_GUIDE).toContain('- money.estimated_value_inr: number (Rupees; 1 lakh');
  });

  it('is turned into the stored shape', () => {
    const entry = (field: string, value: unknown) => ({ field, value, confidence: 0.8, page: 1 });
    const fields = fieldsOf(
      fromProvider({
        fields: [
          entry('money.estimated_value_inr', 'Rs. 24,50,000'),
          entry('money.estimated_value_inr', '1'), // only the first counts
          entry('money.emd_inr', 'about 5000'),
          entry('money.price_variation', 'FALSE'),
          entry('identity.tender_type', 'Open'),
          entry('identity.division', 'Vikasnagar'),
          entry('made.up', 'x'),
          { ...entry('contact.phone', '0135'), page: 0 },
          'broken',
        ],
        keywords: ['road'],
        locations: [{ state: 'Uttarakhand', district: '', block: '', village: '', site_text: '' }],
        required_certificates: ['GST'],
        documents_to_submit: ['PAN card'],
      }),
    );
    expect(fields).toMatchObject({
      money: { estimated_value_inr: 2450000, emd_inr: null, price_variation: false },
      identity: { tender_type: 'open', division: 'Vikasnagar' },
      work: { keywords: ['road'], locations: [{ state: 'Uttarakhand', district: null }] },
      eligibility: { required_certificates: ['GST'] },
      submission: { documents_to_submit: ['PAN card'] },
    });
    expect(Object.keys(fields.confidence!)).toEqual([
      'money.estimated_value_inr',
      'money.price_variation',
      'identity.tender_type',
      'identity.division',
      'contact.phone',
    ]);
    expect(fields.source_pages).not.toHaveProperty(['contact.phone']);
  });

  it.each([null, 'text', [], { fields: 'x', keywords: 3 }])('%j does not throw', (json) => {
    expect(checkAnswer(fromProvider(json), input).ai.summary).toBeNull();
  });
});

describe('buildPrompt', () => {
  const listing = { title: 'Road', organisation: 'PWD', closingAt: null, documentsLocked: false };

  it('sends all pages with their numbers when they fit', () => {
    const { prompt, pagesLeftOut } = buildPrompt({ ...listing, texts });
    expect(prompt).toContain('--- Document 1, page 2 ---\nThe bidder shall visit');
    expect(prompt).toContain('--- Document 2, page 1 ---');
    expect(pagesLeftOut).toBe(0);
  });

  it('keeps the first pages and the pages with key words when there is too much', () => {
    const pages = Array.from({ length: 20 }, (_, i) => `page ${i + 1} `.padEnd(100, '.'));
    pages[14] = 'पात्रता और धरोहर राशि '.padEnd(100, '.');
    const { prompt, pagesLeftOut } = buildPrompt({ ...listing, texts: [pages.join('\f')] }, 500);
    expect([...prompt.matchAll(/page (\d+) ---/g)].map((match) => match[1])).toEqual([
      '1',
      '2',
      '3',
      '4',
      '15',
    ]);
    expect(pagesLeftOut).toBe(15);
  });

  it('works from the listing alone and says when documents are locked', () => {
    const { prompt } = buildPrompt({ ...listing, texts: [], documentsLocked: true });
    expect(prompt).toContain('No document text is available.');
    expect(prompt).toContain('documents are locked');
  });
});

describe('aiExtract', () => {
  const tender = { ...input, title: 'Road', organisation: 'PWD', closingAt: null };

  const usage = { inputTokens: 10, outputTokens: 2, costInr: 0.5 };

  it('asks once and returns the checked answer with its usage', async () => {
    const requests: LlmRequest[] = [];
    const result = await aiExtract(
      {
        completeJson: (request) => {
          requests.push(request);
          const json = { summary: 'Short.' };
          return Promise.resolve(ok({ json, model: 'fake-1', usage }));
        },
      },
      tender,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]!.schema).toBe(aiAnswerJsonSchema);
    expect(result._unsafeUnwrap()).toMatchObject({
      ai: { summary: 'Short.', model: 'fake-1', schemaVersion: 2 },
      usage,
    });
  });

  it('passes a failure on', async () => {
    const failure = new LlmError('timeout', 'too slow');
    const llm = { completeJson: () => Promise.resolve(err(failure)) };
    expect((await aiExtract(llm, tender))._unsafeUnwrapErr()).toBe(failure);
  });
});

import { documentName, fromAi, portalName } from '../../../../src/modules/processor/tender-view';

describe('tender page data', () => {
  it('turns the AI fields into what the API shows', () => {
    const view = fromAi({
      identity: { nit_number: 'PWD/114' },
      work: { completion_period_days: 180 },
      money: { tender_fee_inr: 1000 },
      dates: { bid_opening: '2027-01-07T11:30:00+05:30' },
      eligibility: {
        registration_class: 'Class C or above',
        min_turnover_inr: 5000000,
        turnover_years: 3,
        required_certificates: ['GST'],
        jv_allowed: false,
      },
      notable_points: [
        { title: 'Site visit', detail: 'Needed.', source_quote: 'q', page: 4 },
        'not an object',
      ],
      other_facts: [{ label: 'Defect liability period', value: '3 years', page: null }],
      evidence: [
        { field: 'work.completion_period_days', confidence: 0.5, page: 1 },
        { field: 'money.emd_inr', confidence: 0.95, page: 1 },
        { field: 'contact.phone', confidence: 0.1, page: 1 },
      ],
    });
    expect(view).toEqual({
      nitNumber: 'PWD/114',
      tenderFee: 1000,
      bidOpeningAt: new Date('2027-01-07T06:00:00Z'),
      completionPeriodDays: 180,
      eligibility: [
        'Registration: Class C or above',
        'Turnover of at least Rs 50,00,000 over 3 years',
        'Certificate: GST',
        'Joint ventures not allowed',
      ],
      notablePoints: [{ title: 'Site visit', detail: 'Needed.', page: 4 }],
      otherFacts: [{ label: 'Defect liability period', value: '3 years', page: null }],
      lowConfidenceFields: ['completion_period_days'],
    });
  });

  it('is empty, not broken, without AI fields', () => {
    expect(fromAi(null)).toMatchObject({ nitNumber: null, eligibility: [], notablePoints: [] });
  });

  it('names documents and portals', () => {
    expect(documentName('https://x.in/files/NIT%20114.pdf?id=2', 1)).toBe('NIT 114.pdf');
    expect(documentName('https://x.in/download?id=2', 2)).toBe('Document 2');
    expect(documentName('https://x.in/%E0%A4%A', 3)).toBe('Document 3');
    expect(portalName('https://www.uktenders.gov.in/t/1')).toBe('uktenders.gov.in');
  });
});

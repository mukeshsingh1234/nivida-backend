// Puts made-up tenders in the local database, so the web app can be shown without a live portal or
// an AI key: npm run seed:demo. Run it again for fresh dates; `-- --remove` takes them out.
// Every title starts with "DEMO", so nobody takes one for a real tender.
import 'dotenv/config';
import pg from 'pg';

const say = (text) => process.stdout.write(`${text}\n`);
const DAY_MS = 86_400_000;
const LAKH = 100_000;
const SOURCE = 'demo (made-up tenders)';

// title, department, state, district, value in lakh, days left, category, keywords
const TENDERS = [
  [
    'Construction of CC road in village Rampur',
    'PWD Uttarakhand',
    'UK',
    'Dehradun',
    24.5,
    12,
    'Road work',
    ['road', 'cement concrete'],
  ],
  [
    'Bituminous resurfacing of Mussoorie road, km 4 to 11',
    'PWD Uttarakhand',
    'UK',
    'Dehradun',
    186,
    21,
    'Road work',
    ['road', 'bituminous', 'resurfacing'],
  ],
  [
    'ग्राम कालसी में सड़क का निर्माण',
    'ग्रामीण निर्माण विभाग, उत्तराखंड',
    'UK',
    'Dehradun',
    38,
    9,
    'Road work',
    ['road', 'village road'],
  ],
  [
    'Construction of 6 classrooms at Government Inter College',
    'Education Department Uttarakhand',
    'UK',
    'Haridwar',
    92,
    18,
    'Building work',
    ['building', 'classroom', 'school'],
  ],
  [
    'Repair and painting of district hospital building',
    'Health Department Uttarakhand',
    'UK',
    'Nainital',
    41,
    7,
    'Building work',
    ['building', 'painting', 'hospital'],
  ],
  [
    'Drinking water pipeline and overhead tank',
    'Uttarakhand Jal Sansthan',
    'UK',
    'Tehri Garhwal',
    134,
    25,
    'Water supply',
    ['water', 'pipeline', 'tank'],
  ],
  [
    'RCC bridge over Song river',
    'PWD Uttarakhand',
    'UK',
    'Dehradun',
    415,
    30,
    'Bridge work',
    ['bridge', 'rcc'],
  ],
  [
    'Widening of Meerut bypass road',
    'PWD Uttar Pradesh',
    'UP',
    'Meerut',
    640,
    28,
    'Road work',
    ['road', 'widening'],
  ],
  [
    'Boundary wall and office building for block office',
    'Rural Development Uttar Pradesh',
    'UP',
    'Bareilly',
    29,
    5,
    'Building work',
    ['building', 'boundary wall'],
  ],
  [
    'Street lights with LED fittings in 12 wards',
    'Nagar Nigam Haridwar',
    'UK',
    'Haridwar',
    56,
    14,
    'Electrical work',
    ['electrical', 'street light', 'led'],
  ],
  [
    'Rooftop solar plant of 100 kW',
    'Uttarakhand Renewable Energy Agency',
    'UK',
    'Dehradun',
    61,
    16,
    'Solar work',
    ['solar', 'electrical'],
  ],
  [
    'Supply of 150 desktop computers and printers',
    'Education Department Uttar Pradesh',
    'UP',
    'Lucknow',
    88,
    11,
    'IT hardware',
    ['computer', 'printer', 'it hardware'],
  ],
  [
    'Housekeeping and security staff for 2 years',
    'Medical College Dehradun',
    'UK',
    'Dehradun',
    74,
    8,
    'Manpower services',
    ['housekeeping', 'security', 'manpower'],
  ],
  [
    'Storm water drain along Rispana',
    'Nagar Nigam Dehradun',
    'UK',
    'Dehradun',
    118,
    19,
    'Drainage work',
    ['drain', 'drainage'],
  ],
  [
    'Supply of school furniture',
    'Education Department Himachal Pradesh',
    'HP',
    'Shimla',
    33,
    10,
    'Furniture',
    ['furniture', 'desk'],
  ],
];

const url = new URL(process.env.DATABASE_URL ?? 'missing://');
if (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1'].includes(url.hostname)) {
  say('Demo tenders go only into a database on this computer. Check DATABASE_URL.');
  process.exit(1);
}

const db = new pg.Client({ connectionString: url.href });
await db.connect();
try {
  await db.query('BEGIN');
  // Matches, feedback and alerts of demo tenders go with them.
  await db.query(
    'DELETE FROM tenders WHERE source_id IN (SELECT id FROM sources WHERE name = $1)',
    [SOURCE],
  );
  await db.query('DELETE FROM sources WHERE name = $1', [SOURCE]);
  if (!process.argv.includes('--remove')) await addTenders();
  await db.query('COMMIT');
  say(
    process.argv.includes('--remove')
      ? 'The demo tenders are removed.'
      : `${TENDERS.length} demo tenders added. The running server matches them in a few seconds.`,
  );
} catch (error) {
  await db.query('ROLLBACK');
  say(
    error.code === '42P01' ? 'Run `npm run migrate` first.' : `Nothing changed: ${error.message}`,
  );
  process.exitCode = 1;
} finally {
  await db.end();
}

async function addTenders() {
  // Not active: the collector never runs it.
  const source = await db.query(
    `INSERT INTO sources (name, type, base_url, schedule, active)
     VALUES ($1, 'website', 'https://example.com', '0 0 1 1 *', false) RETURNING id`,
    [SOURCE],
  );
  const sourceId = source.rows[0].id;

  for (const [index, row] of TENDERS.entries()) {
    const [title, department, state, district, lakhs, daysLeft, category, keywords] = row;
    const number = `DEMO-${index + 1}`;
    const value = Math.round(lakhs * LAKH);
    const closing = new Date(Date.now() + daysLeft * DAY_MS);
    closing.setUTCHours(9, 30, 0, 0); // 3 pm in India
    const bidOpening = new Date(closing.getTime() + DAY_MS);

    const tender = await db.query(
      `INSERT INTO tenders (source_id, external_id, fingerprint, title, organisation, state,
         district, value_inr, emd_inr, published_at, closing_at, status)
       VALUES ($1, $2, encode(sha256(convert_to($3::text, 'UTF8')), 'hex'), $3::text, $4, $5, $6, $7, $8,
         now() - interval '1 day', $9, 'open')
       RETURNING id`,
      [
        sourceId,
        number,
        `DEMO: ${title}`,
        department,
        state,
        district,
        value,
        value * 0.02,
        closing,
      ],
    );
    const id = tender.rows[0].id;
    await db.query(
      `INSERT INTO tender_sources
         (source_id, external_id, tender_id, url, first_seen_at, last_seen_at)
       VALUES ($1, $2, $3, $4, now(), now())`,
      [sourceId, number, id, `https://example.com/${number}`],
    );
    await db.query('INSERT INTO tender_versions (tender_id, version_no) VALUES ($1, 1)', [id]);
    await db.query(
      `INSERT INTO tender_status_history (tender_id, from_status, to_status, event)
       VALUES ($1, NULL, 'received', 'collected'), ($1, 'received', 'open', 'pipeline_finished')`,
      [id],
    );
    const fields = {
      identity: { nit_number: number },
      work: { category, keywords, work_description: title, completion_period_days: 180 },
      money: { estimated_value_inr: value, emd_inr: value * 0.02, tender_fee_inr: 1000 },
      eligibility: {
        min_turnover_inr: Math.round(value * 0.3),
        turnover_years: 3,
        required_certificates: ['GST registration'],
      },
      dates: { bid_opening: bidOpening.toISOString() },
    };
    await db.query(
      `INSERT INTO tender_ai (tender_id, summary, fields_json, schema_version, model)
       VALUES ($1, $2, $3, 2, 'demo')`,
      [
        id,
        `Made-up tender for a demo, not a real one. ${category} in ${district}, to be finished in 180 days.`,
        JSON.stringify(fields),
      ],
    );
    await db.query(
      "INSERT INTO queue_jobs (topic, consumer_group, payload) VALUES ('tender.created', 'matcher', $1)",
      [JSON.stringify({ correlation_id: number, tender_id: Number(id), version_no: 1 })],
    );
  }
}

// Load test (backend-lld.md, Testing): npm run test:load [-- --tenders 1000 --users 1000]
// Many tenders are ready to be matched at once and each one fits 10 users. Meanwhile k6 opens pages
// as signed-in users. Everything runs in throw-away containers: PostgreSQL, k6, the built server
// and a mail server that only counts. Not covered: portals, documents, OCR and the AI.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { PostgreSqlContainer } from '@testcontainers/postgresql';
import jwt from 'jsonwebtoken';
import pg from 'pg';

const { values } = parseArgs({
  options: {
    tenders: { type: 'string', default: '1000' },
    users: { type: 'string', default: '1000' },
  },
});
const TENDERS = Number(values.tenders);
const USERS = Number(values.users);
const FIT = 10; // users for each tender
const EXPECTED = TENDERS * FIT;
const LIMIT_MS = 30 * 60_000; // NFR-4: alerted within 30 minutes
const API_PORT = 4100;
const SECRET = 'load-test-secret-at-least-32-characters';
const root = join(import.meta.dirname, '../..');
const say = (text) => process.stdout.write(`${text}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Accepts every email and counts who got which subject. */
function startMailServer(mails) {
  const server = createServer((socket) => {
    let buffer = '';
    let to = '';
    let inData = false;
    socket.on('error', () => undefined);
    socket.write('220 load\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (;;) {
        const end = buffer.indexOf(inData ? '\r\n.\r\n' : '\r\n');
        if (end < 0) return;
        const part = buffer.slice(0, end);
        buffer = buffer.slice(end + (inData ? 5 : 2));
        if (inData) {
          const key = `${to} ${/^Subject: (.*)$/m.exec(part)?.[1]}`;
          mails.set(key, (mails.get(key) ?? 0) + 1);
          inData = false;
          socket.write('250 ok\r\n');
        } else if (/^DATA/i.test(part)) {
          inData = true;
          socket.write('354 go\r\n');
        } else if (/^QUIT/i.test(part)) {
          socket.end('221 bye\r\n');
        } else {
          to = /^RCPT TO:<(.*)>/i.exec(part)?.[1] ?? to;
          socket.write('250 ok\r\n');
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/** Users in groups of 10; every tender needs the trade of one group. */
async function seed(db) {
  const groups = Math.ceil(USERS / FIT);
  await db.query(
    `WITH u AS (
       INSERT INTO users (email, role)
       SELECT 'load-' || n || '@example.com', 'user' FROM generate_series(0, $1::int - 1) n
       RETURNING id, email, split_part(split_part(email, '-', 2), '@', 1)::int AS n
     ), c AS (
       INSERT INTO alert_channels (user_id, type, address, verified, enabled)
       SELECT id, 'email', email, true, true FROM u
     )
     INSERT INTO business_profiles (user_id, description, states, types)
     SELECT id, 'Contractor for trade' || (n / $2::int) || 'x and pump' || (n / $2::int) || 'x jobs',
            '{UK}', '{tender}' FROM u`,
    [USERS, FIT],
  );
  await db.query(
    `WITH s AS (
       INSERT INTO sources (name, type, base_url, schedule, active)
       VALUES ('load', 'website', 'https://example.com', '0 0 1 1 *', false) RETURNING id
     ), t AS (
       INSERT INTO tenders (source_id, external_id, fingerprint, title, organisation, state,
                            value_inr, closing_at, status)
       SELECT s.id, 'L' || n, md5(n::text) || md5(n::text), 'Load tender ' || n, 'PWD', 'UK',
              2450000, now() + interval '20 days', 'open'
       FROM s, generate_series(0, $1::int - 1) n
       RETURNING id, source_id, external_id, substr(external_id, 2)::int AS n
     ), seen AS (
       INSERT INTO tender_sources (source_id, external_id, tender_id, url, first_seen_at, last_seen_at)
       SELECT source_id, external_id, id, 'https://example.com/' || external_id, now(), now() FROM t
     ), v AS (
       INSERT INTO tender_versions (tender_id, version_no) SELECT id, 1 FROM t
     )
     INSERT INTO tender_ai (tender_id, summary, fields_json, schema_version, model)
     SELECT id, 'Load test.', jsonb_build_object('work', jsonb_build_object(
              'category', 'trade' || (n % $2::int) || 'x',
              'keywords', jsonb_build_array('pump' || (n % $2::int) || 'x'))), 2, 'load' FROM t`,
    [TENDERS, groups],
  );
  const { rows } = await db.query('SELECT id FROM users ORDER BY id');
  return rows.map(({ id }) => jwt.sign({ role: 'user' }, SECRET, { subject: id, expiresIn: '1h' }));
}

const environment = (databaseUrl, smtpPort) => ({
  PATH: process.env.PATH,
  NODE_ENV: 'production',
  PORT: String(API_PORT),
  METRICS_PORT: String(API_PORT + 1),
  DATABASE_URL: databaseUrl,
  FRONTEND_ORIGIN: 'http://localhost:3000',
  API_PUBLIC_URL: `http://localhost:${API_PORT}`,
  LOG_LEVEL: 'error',
  JWT_SECRET: SECRET,
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: String(smtpPort),
  SMTP_SECURE: 'false',
  MAIL_FROM: 'Nivida <load@example.com>',
  // Nothing is stored in this test, so there is no storage behind this address.
  S3_ENDPOINT: 'http://127.0.0.1:9',
  S3_BUCKET: 'load',
  S3_ACCESS_KEY_ID: 'load',
  S3_SECRET_ACCESS_KEY: 'load',
});
const start = (file, env) =>
  spawn(process.execPath, [file], { cwd: root, env, stdio: ['ignore', 'ignore', 'inherit'] });

async function waitUntilHealthy(child) {
  for (let tries = 0; tries < 60; tries += 1) {
    if (child.exitCode !== null) throw new Error('the server stopped');
    const ok = await fetch(`http://127.0.0.1:${API_PORT}/health`).then(
      (res) => res.ok,
      () => false,
    );
    if (ok) return;
    await sleep(500);
  }
  throw new Error('the server is not healthy');
}

function runK6(folder, duration) {
  const args = ['run', '--rm', '--network', 'host', '--user', String(process.getuid?.() ?? 0)];
  args.push('-v', `${folder}:/data:ro`, '-v', `${import.meta.dirname}:/scripts:ro`);
  args.push('-e', `BASE_URL=http://127.0.0.1:${API_PORT}/api/v1`, '-e', `DURATION=${duration}`);
  args.push('grafana/k6:1.4.0', 'run', '--quiet', '/scripts/api.mjs');
  const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => resolve({ passed: code === 0, output }));
  });
}

const mails = new Map();
const mailServer = await startMailServer(mails);
const folder = await mkdtemp(join(tmpdir(), 'nivida-load-'));
let container;
let db;
let server;
try {
  container = await new PostgreSqlContainer('pgvector/pgvector:pg16').start();
  const env = environment(container.getConnectionUri(), mailServer.address().port);
  const migrated = start('dist/database/migrate.js', env);
  if ((await new Promise((resolve) => migrated.on('exit', resolve))) !== 0) {
    throw new Error('the migrations failed');
  }
  db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 2 });
  await writeFile(join(folder, 'sessions.json'), JSON.stringify(await seed(db)), { mode: 0o600 });
  server = start('dist/server.js', env);
  await waitUntilHealthy(server);

  say(`${TENDERS} tenders at once, ${USERS} users, ${EXPECTED} alerts expected`);
  const startedAt = Date.now();
  await db.query(
    `INSERT INTO queue_jobs (topic, consumer_group, payload)
     SELECT 'tender.created', 'matcher',
            jsonb_build_object('correlation_id', 'load-' || id, 'tender_id', id, 'version_no', 1)
     FROM tenders ORDER BY id`,
  );
  await db.query('NOTIFY queue_jobs');
  const api = runK6(folder, TENDERS >= 500 ? '2m' : '45s');

  let matchedAt;
  let left;
  let lastReport = startedAt;
  do {
    await sleep(500);
    const { rows } = await db.query(
      `SELECT count(*) FILTER (WHERE topic = 'tender.created')::int AS tenders, count(*)::int AS jobs
       FROM queue_jobs WHERE status IN ('pending', 'running')`,
    );
    left = rows[0];
    if (left.tenders === 0) matchedAt ??= Date.now();
    if (Date.now() - lastReport > 15_000) {
      lastReport = Date.now();
      say(`  ${seconds(startedAt)} s: ${left.tenders} tenders to match, ${mails.size} emails sent`);
    }
  } while (left.jobs > 0 && Date.now() - startedAt < LIMIT_MS);
  const total = seconds(startedAt);
  const { passed, output } = await api;

  const { rows } = await db.query(
    `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY wait)::int AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY wait)::int AS p95, max(wait)::int AS max
     FROM (SELECT extract(epoch FROM sent_at - to_timestamp($1 / 1000.0)) AS wait
           FROM notifications WHERE status = 'sent') waits`,
    [startedAt],
  );
  const dead = await db.query("SELECT count(*)::int AS n FROM queue_jobs WHERE status = 'dead'");
  const twice = [...mails.values()].filter((count) => count > 1).length;
  say(`all tenders matched after ${matchedAt ? seconds(startedAt, matchedAt) : 'never'} s`);
  say(`queue empty after ${total} s`);
  say(
    `alert after the tender was ready: p50 ${rows[0].p50} s, p95 ${rows[0].p95} s, max ${rows[0].max} s`,
  );
  say(`emails: ${mails.size} of ${EXPECTED}, sent twice: ${twice}, dead jobs: ${dead.rows[0].n}`);
  say(output);
  const good =
    passed && mails.size === EXPECTED && twice === 0 && dead.rows[0].n === 0 && left.jobs === 0;
  say(good ? 'PASS' : 'FAIL');
  process.exitCode = good ? 0 : 1;
} finally {
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await new Promise((resolve) => server.on('exit', resolve));
  }
  await db?.end();
  await container?.stop();
  mailServer.close();
  await rm(folder, { recursive: true });
}

function seconds(from, to = Date.now()) {
  return Math.round((to - from) / 1000);
}

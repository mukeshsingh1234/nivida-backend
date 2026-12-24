import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

import { createDb } from '../../../src/database/db';
import type { Db } from '../../../src/database/db';
import { MigrationError, runMigrations } from '../../../src/database/migrator';
import { startPostgres } from '../../helpers/postgres';

const REAL_MIGRATIONS = join(__dirname, '../../../src/database/migrations');

let container: StartedPostgreSqlContainer;
let db: Db;

beforeAll(async () => {
  container = await startPostgres();
}, 120_000);

afterAll(async () => {
  await container?.stop();
});

beforeEach(async () => {
  db = createDb({ connectionString: container.getConnectionUri(), max: 2 });
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.query('DROP EXTENSION IF EXISTS vector');
});

afterEach(async () => {
  await db.end();
});

/** A throwaway migrations folder with the given files. */
async function migrationsDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nivida-migrations-'));
  for (const [name, sql] of Object.entries(files)) await writeFile(join(dir, name), sql);
  return dir;
}

async function appliedVersions(): Promise<string[]> {
  const { rows } = await db.query<{ version: string }>(
    'SELECT version FROM schema_migrations ORDER BY version',
  );
  return rows.map((row) => row.version);
}

describe('runMigrations', () => {
  it('applies 001-extensions.sql and enables pgvector', async () => {
    const report = await runMigrations(db, REAL_MIGRATIONS);

    expect(report.applied).toContain('001-extensions.sql');
    const { rows } = await db.query("SELECT extname FROM pg_extension WHERE extname = 'vector'");
    expect(rows).toHaveLength(1);
    const distance = await db.query<{ d: number }>(
      "SELECT '[1,0]'::vector <=> '[0,1]'::vector AS d",
    );
    expect(Number(distance.rows[0]?.d)).toBeCloseTo(1);
  });

  it('records each applied file in schema_migrations with a checksum and UTC time', async () => {
    await runMigrations(db, REAL_MIGRATIONS);
    const { rows } = await db.query<{ version: string; name: string; checksum: string }>(
      'SELECT version, name, checksum FROM schema_migrations',
    );
    const checksum = expect.stringMatching(/^[0-9a-f]{64}$/);
    expect(rows).toEqual([
      { version: '001', name: '001-extensions.sql', checksum },
      { version: '002', name: '002-queue-jobs.sql', checksum },
      { version: '003', name: '003-accounts.sql', checksum },
      { version: '004', name: '004-alert-channels.sql', checksum },
      { version: '005', name: '005-collector-sources.sql', checksum },
      { version: '006', name: '006-collector-row-hashes.sql', checksum },
      { version: '007', name: '007-collector-breaker-retry.sql', checksum },
      { version: '008', name: '008-processor-tenders.sql', checksum },
      { version: '009', name: '009-processor-tender-ai.sql', checksum },
      { version: '010', name: '010-matcher.sql', checksum },
      { version: '011', name: '011-channel-codes.sql', checksum },
      { version: '012', name: '012-notifications.sql', checksum },
      { version: '013', name: '013-ai-answers.sql', checksum },
      { version: '014', name: '014-daily-digest.sql', checksum },
    ]);
    const tz = await db.query<{ TimeZone: string }>('SHOW timezone');
    expect(tz.rows[0]?.TimeZone).toBe('UTC');
  });

  it('applies files in number order and skips them on the next run', async () => {
    const dir = await migrationsDir({
      '002-table-b.sql': 'CREATE TABLE b (a_id INT REFERENCES a(id));',
      '001-table-a.sql': 'CREATE TABLE a (id INT PRIMARY KEY);',
    });
    try {
      expect(await runMigrations(db, dir)).toEqual({
        applied: ['001-table-a.sql', '002-table-b.sql'],
        skipped: [],
      });
      expect(await runMigrations(db, dir)).toEqual({
        applied: [],
        skipped: ['001-table-a.sql', '002-table-b.sql'],
      });
      expect(await appliedVersions()).toEqual(['001', '002']);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('rolls back a failing migration and does not record it', async () => {
    const dir = await migrationsDir({
      '001-ok.sql': 'CREATE TABLE ok (id INT);',
      '002-broken.sql': 'CREATE TABLE half (id INT); SELECT * FROM no_such_table;',
    });
    try {
      await expect(runMigrations(db, dir)).rejects.toThrow(/002-broken\.sql failed/);
      expect(await appliedVersions()).toEqual(['001']);
      const { rows } = await db.query("SELECT to_regclass('public.half') AS t");
      expect(rows[0]).toEqual({ t: null });
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('stops when an applied migration was edited', async () => {
    const dir = await migrationsDir({ '001-a.sql': 'CREATE TABLE a (id INT);' });
    try {
      await runMigrations(db, dir);
      await writeFile(join(dir, '001-a.sql'), 'CREATE TABLE a (id BIGINT);');
      await expect(runMigrations(db, dir)).rejects.toThrow(
        'Migration 001-a.sql was changed after it was applied. Add a new migration instead.',
      );
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it.each([
    [{ 'add-users.sql': 'SELECT 1;' }, /Bad migration file name/],
    [{ '001-a.sql': 'SELECT 1;', '001-b.sql': 'SELECT 1;' }, /Two migration files use number 001/],
  ])('rejects a bad set of files %#', async (files, message) => {
    const dir = await migrationsDir(files);
    try {
      await expect(runMigrations(db, dir)).rejects.toThrow(MigrationError);
      await expect(runMigrations(db, dir)).rejects.toThrow(message);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('lets only one runner apply migrations when two start at once', async () => {
    const dir = await migrationsDir({ '001-a.sql': 'CREATE TABLE a (id INT);' });
    try {
      const [first, second] = await Promise.all([runMigrations(db, dir), runMigrations(db, dir)]);
      expect([...first.applied, ...second.applied]).toEqual(['001-a.sql']);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

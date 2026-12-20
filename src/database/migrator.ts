import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Db } from './db';

/** Migration files are named NNN-short-name.sql, for example 001-extensions.sql. */
const FILE_PATTERN = /^(\d{3})-[a-z0-9-]+\.sql$/;

/** Any fixed number; only used so two processes never run migrations at the same time. */
const MIGRATION_LOCK_ID = 7_310_412;

export type MigrationFile = { version: string; name: string; sql: string; checksum: string };
export type MigrationReport = { applied: string[]; skipped: string[] };

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

/** Reads and orders the migration files. Fails on bad names and on duplicate numbers. */
export async function readMigrations(dir: string): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
  const seen = new Set<string>();
  const files: MigrationFile[] = [];
  for (const name of names) {
    const match = FILE_PATTERN.exec(name);
    if (!match?.[1]) {
      throw new MigrationError(`Bad migration file name "${name}". Use NNN-short-name.sql.`);
    }
    const version = match[1];
    if (seen.has(version)) throw new MigrationError(`Two migration files use number ${version}.`);
    seen.add(version);
    const sql = await readFile(join(dir, name), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    files.push({ version, name, sql, checksum });
  }
  return files;
}

/**
 * Applies every migration not yet in schema_migrations, in number order, each in its own
 * transaction. A file that was changed after it was applied stops the run: never edit a
 * merged migration, add a new one instead.
 */
export async function runMigrations(db: Db, dir: string): Promise<MigrationReport> {
  const files = await readMigrations(dir);
  const client = await db.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    CHAR(3)     PRIMARY KEY,
        name       TEXT        NOT NULL,
        checksum   CHAR(64)    NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations',
    );
    const applied = new Map(rows.map((row) => [row.version, row.checksum]));

    const report: MigrationReport = { applied: [], skipped: [] };
    for (const file of files) {
      const checksum = applied.get(file.version);
      if (checksum !== undefined) {
        if (checksum !== file.checksum) {
          throw new MigrationError(
            `Migration ${file.name} was changed after it was applied. Add a new migration instead.`,
          );
        }
        report.skipped.push(file.name);
        continue;
      }
      try {
        await client.query('BEGIN');
        await client.query(file.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [file.version, file.name, file.checksum],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new MigrationError(`Migration ${file.name} failed: ${String(error)}`);
      }
      report.applied.push(file.name);
    }
    return report;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {
      // The lock is released with the session anyway.
    });
    client.release();
  }
}

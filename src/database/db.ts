import { Pool } from 'pg';
import type { PoolClient } from 'pg';

import type { Result } from '../shared/utils/result';
import { logger } from '../shared/utils/logger';

export type Db = Pool;
export type DbClient = PoolClient;

export type DbConfig = {
  connectionString: string;
  max: number;
  connectionTimeoutMillis?: number;
};

/** Creates the pg pool. Every connection uses UTC, so TIMESTAMPTZ values never shift. */
export function createDb(config: DbConfig): Db {
  const pool = new Pool({
    connectionString: config.connectionString,
    max: config.max,
    connectionTimeoutMillis: config.connectionTimeoutMillis ?? 5000,
    idleTimeoutMillis: 30_000,
    options: '-c timezone=UTC',
  });
  // An idle client can lose its connection (DB restart). Log it instead of crashing the process.
  pool.on('error', (error) => logger.error('postgres pool error', { error }));
  return pool;
}

/**
 * Runs fn inside one transaction on one client.
 * Commits when fn returns Ok; rolls back when fn returns Err or throws (and rethrows).
 * A data change and its queue_jobs row must be written through the same client.
 */
export async function withTransaction<T, E>(
  db: Db,
  fn: (client: DbClient) => Promise<Result<T, E>>,
): Promise<Result<T, E>> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query(result.isOk() ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError: unknown) => {
      logger.error('rollback failed', { error: rollbackError });
    });
    throw error;
  } finally {
    client.release();
  }
}

/** Health check: true when the database answers within timeoutMs. Never throws. */
export async function pingDb(db: Db, timeoutMs = 2000): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const ping = db.query('SELECT 1').then(
    () => true,
    () => false,
  );
  try {
    return await Promise.race([ping, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

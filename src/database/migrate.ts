// `npm run migrate`: applies pending SQL migrations from src/database/migrations.
import { join } from 'node:path';

import { loadEnv } from '../config/env';
import { logger } from '../shared/utils/logger';
import { createDb } from './db';
import { runMigrations } from './migrator';

async function main(): Promise<void> {
  const env = loadEnv();
  logger.level = env.LOG_LEVEL;
  const db = createDb({ connectionString: env.DATABASE_URL, max: 1 });
  try {
    const report = await runMigrations(db, join(__dirname, 'migrations'));
    logger.info('migrations done', report);
  } finally {
    await db.end();
  }
}

main().catch((error: unknown) => {
  logger.error('migrations failed', { error });
  process.exitCode = 1;
});

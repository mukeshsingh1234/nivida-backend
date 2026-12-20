import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

/** Same image as docker-compose.yml: PostgreSQL 16 with pgvector. */
export const POSTGRES_IMAGE = 'pgvector/pgvector:pg16';

export function startPostgres(): Promise<StartedPostgreSqlContainer> {
  return new PostgreSqlContainer(POSTGRES_IMAGE).start();
}

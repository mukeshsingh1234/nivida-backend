import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

import { createDb, withTransaction } from '../../../src/database/db';
import type { Db } from '../../../src/database/db';
import { err, ok } from '../../../src/shared/utils/result';
import { startPostgres } from '../../helpers/postgres';

let container: StartedPostgreSqlContainer;
let db: Db;

beforeAll(async () => {
  container = await startPostgres();
  db = createDb({ connectionString: container.getConnectionUri(), max: 2 });
  await db.query('CREATE TABLE items (name TEXT PRIMARY KEY)');
}, 120_000);

afterAll(async () => {
  await db?.end();
  await container?.stop();
});

beforeEach(async () => {
  await db.query('TRUNCATE items');
});

async function names(): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>('SELECT name FROM items ORDER BY name');
  return rows.map((row) => row.name);
}

describe('withTransaction', () => {
  it('commits when the function returns Ok', async () => {
    const result = await withTransaction(db, async (client) => {
      await client.query("INSERT INTO items VALUES ('a'), ('b')");
      return ok(2);
    });
    expect(result.isOk() && result.value).toBe(2);
    expect(await names()).toEqual(['a', 'b']);
  });

  it('rolls back when the function returns Err', async () => {
    const result = await withTransaction(db, async (client) => {
      await client.query("INSERT INTO items VALUES ('a')");
      return err('stop');
    });
    expect(result.isErr()).toBe(true);
    expect(await names()).toEqual([]);
  });

  it('rolls back and rethrows when the function throws', async () => {
    await expect(
      withTransaction(db, async (client) => {
        await client.query("INSERT INTO items VALUES ('a')");
        await client.query("INSERT INTO items VALUES ('a')");
        return ok(undefined);
      }),
    ).rejects.toThrow(/duplicate key/);
    expect(await names()).toEqual([]);
  });

  it('gives the connection back to the pool every time', async () => {
    for (let i = 0; i < 5; i += 1) {
      await withTransaction(db, async () => Promise.resolve(err('x')));
    }
    expect(db.totalCount).toBeLessThanOrEqual(2);
    expect(db.idleCount).toBe(db.totalCount);
  });
});

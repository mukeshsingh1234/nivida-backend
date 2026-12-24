import { join } from 'node:path';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

import { createDb } from '../../../../src/database/db';
import type { Db } from '../../../../src/database/db';
import { runMigrations } from '../../../../src/database/migrator';
import { CachedLlmClient } from '../../../../src/shared/ai/cache';
import { LlmError } from '../../../../src/shared/ai/llm.client';
import type { LlmAnswer, LlmClient, LlmRequest } from '../../../../src/shared/ai/llm.client';
import { err, ok } from '../../../../src/shared/utils/result';
import type { Result } from '../../../../src/shared/utils/result';
import { startPostgres } from '../../../helpers/postgres';
import { silenceLogger } from '../../../helpers/silence-logger';

silenceLogger();

let container: StartedPostgreSqlContainer;
let db: Db;
let asked: number;
let reply: Result<LlmAnswer, LlmError>;

const answer: LlmAnswer = {
  json: { summary: 'Road work \u0000 near Kalsi', fields: [] },
  model: 'fake-1-20261201',
  usage: { inputTokens: 100, outputTokens: 20, costInr: 0.25 },
};
const question: LlmRequest = { system: 'Rules', prompt: 'Tender', schema: { type: 'object' } };
const inner: LlmClient = {
  completeJson: () => {
    asked += 1;
    return Promise.resolve(reply);
  },
};

beforeAll(async () => {
  container = await startPostgres();
  db = createDb({ connectionString: container.getConnectionUri(), max: 2 });
  await runMigrations(db, join(__dirname, '../../../../src/database/migrations'));
}, 120_000);
afterAll(async () => {
  await db?.end();
  await container?.stop();
});
beforeEach(async () => {
  asked = 0;
  reply = ok(answer);
  await db.query('TRUNCATE ai_answers');
});

describe('CachedLlmClient', () => {
  it('asks once and then gives the same answer without a cost', async () => {
    const client = new CachedLlmClient(inner, db, 'fake-1');
    expect((await client.completeJson(question))._unsafeUnwrap()).toEqual(answer);
    expect((await client.completeJson(question))._unsafeUnwrap()).toEqual({
      ...answer,
      usage: { inputTokens: 0, outputTokens: 0, costInr: 0 },
    });
    expect(asked).toBe(1);
  });

  it.each([
    ['prompt', { ...question, prompt: 'Another tender' }, 'fake-1'],
    ['instructions', { ...question, system: 'New rules' }, 'fake-1'],
    ['schema', { ...question, schema: { type: 'array' } }, 'fake-1'],
    ['model', question, 'fake-2'],
  ])('asks again for another %s', async (_name, request, model) => {
    await new CachedLlmClient(inner, db, 'fake-1').completeJson(question);
    await new CachedLlmClient(inner, db, model).completeJson(request);
    expect(asked).toBe(2);
  });

  it('does not keep a failure', async () => {
    const client = new CachedLlmClient(inner, db, 'fake-1');
    reply = err(new LlmError('timeout', 'no answer'));
    expect((await client.completeJson(question)).isErr()).toBe(true);
    reply = ok(answer);
    expect((await client.completeJson(question)).isOk()).toBe(true);
    expect(asked).toBe(2);
  });

  it('asks the AI when the cache does not work', async () => {
    const broken = { query: () => Promise.reject(new Error('database is down')) } as unknown as Db;
    const client = new CachedLlmClient(inner, broken, 'fake-1');
    expect((await client.completeJson(question))._unsafeUnwrap()).toEqual(answer);
    expect(asked).toBe(1);
  });
});

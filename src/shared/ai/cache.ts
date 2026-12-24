import { createHash } from 'node:crypto';

import type { Db } from '../../database/db';
import { logger } from '../utils/logger';
import { ok } from '../utils/result';
import type { Result } from '../utils/result';
import type { LlmAnswer, LlmClient, LlmError, LlmRequest } from './llm.client';

const NOTHING_USED = { inputTokens: 0, outputTokens: 0, costInr: 0 };

/**
 * Remembers answers in ai_answers, so the same question is not paid for twice. An answer from the
 * cache has no usage. A cache that cannot be read or written only costs money: the AI is asked.
 */
export class CachedLlmClient implements LlmClient {
  constructor(
    private readonly inner: LlmClient,
    private readonly db: Db,
    /** Part of the key: another model gives another answer. */
    private readonly model: string,
  ) {}

  async completeJson(request: LlmRequest): Promise<Result<LlmAnswer, LlmError>> {
    const hash = this.hashOf(request);
    const known = await this.find(hash);
    if (known) {
      logger.info('AI answer taken from the cache', { model: known.model });
      return ok(known);
    }
    const answer = await this.inner.completeJson(request);
    if (answer.isOk()) await this.save(hash, answer.value);
    return answer;
  }

  private hashOf({ system, prompt, schema }: LlmRequest): string {
    const question = JSON.stringify([this.model, system, prompt, schema]);
    return createHash('sha256').update(question).digest('hex');
  }

  private async find(hash: string): Promise<LlmAnswer | undefined> {
    try {
      const { rows } = await this.db.query<{ model: string; answer: string }>(
        'SELECT model, answer FROM ai_answers WHERE request_hash = $1',
        [hash],
      );
      const row = rows[0];
      return (
        row && { json: JSON.parse(row.answer) as unknown, model: row.model, usage: NOTHING_USED }
      );
    } catch (error) {
      logger.warn('AI cache could not be read', { error });
      return undefined;
    }
  }

  private async save(hash: string, { json, model }: LlmAnswer): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO ai_answers (request_hash, model, answer) VALUES ($1, $2, $3)
         ON CONFLICT (request_hash) DO NOTHING`,
        [hash, model, JSON.stringify(json)],
      );
    } catch (error) {
      logger.warn('AI answer could not be cached', { error });
    }
  }
}

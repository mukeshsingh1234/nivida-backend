import Anthropic from '@anthropic-ai/sdk';

import type { Metrics } from '../metrics/metrics';
import { err, ok } from '../utils/result';
import type { Result } from '../utils/result';
import { LlmError } from './llm.client';
import type { LlmAnswer, LlmClient, LlmRequest, LlmUsage } from './llm.client';

type Price = { input: number; output: number };

/**
 * US dollars for a million tokens (platform.claude.com, pricing, December 2026). Only for the cost
 * metric; the bill is what the provider says. Claude Haiku 5.5 costs more above 100,000 tokens.
 */
const PRICES = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, long: { input: 0.5, output: 2.5 } },
  'claude-sonnet-5-6': { input: 2, output: 10 },
  'claude-opus-5-6': { input: 4, output: 20 },
} satisfies Record<string, Price & { long?: Price }>;
const LONG_PROMPT_TOKENS = 100_000;

export type ClaudeModel = keyof typeof PRICES;

/** Thinking counts too, so this is far above the 2,000 to 3,000 tokens of an answer. */
const MAX_OUTPUT_TOKENS = 16_000;
/** For one call with the SDK's retries (rate limit, overloaded, network). */
const TIMEOUT_MS = 120_000;

export type ClaudeClientOptions = {
  apiKey: string;
  model: ClaudeModel;
  /** Rupees for a dollar, for the cost metric. */
  usdToInr: number;
  metrics: Pick<Metrics, 'externalRequestsTotal' | 'externalRequestDuration'>;
  /** Only tests change these. */
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
};

/** Claude behind LlmClient. The answer follows the JSON Schema through structured outputs. */
export class ClaudeClient implements LlmClient {
  private readonly client: Anthropic;

  constructor(private readonly options: ClaudeClientOptions) {
    this.client = new Anthropic({
      apiKey: options.apiKey,
      authToken: null, // only the key given here, never one from the environment
      maxRetries: options.maxRetries ?? 2,
      ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
    });
  }

  async completeJson(request: LlmRequest): Promise<Result<LlmAnswer, LlmError>> {
    const { metrics } = this.options;
    const stopTimer = metrics.externalRequestDuration.startTimer({ target: 'ai' });
    const result = await this.send(request);
    stopTimer();
    const outcome = result.isOk() ? 'success' : result.error.reason;
    metrics.externalRequestsTotal.inc({ target: 'ai', outcome });
    return result;
  }

  private async send(request: LlmRequest): Promise<Result<LlmAnswer, LlmError>> {
    let message: Anthropic.Message;
    try {
      message = await this.client.messages.create(
        {
          model: this.options.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          system: request.system,
          messages: [{ role: 'user', content: request.prompt }],
          output_config: {
            effort: 'medium',
            format: { type: 'json_schema', schema: request.schema },
          },
        },
        { signal: AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS) },
      );
    } catch (error) {
      return err(toLlmError(error));
    }

    const usage = this.usageOf(message.usage);
    if (message.stop_reason === 'refusal') {
      const category = message.stop_details?.category ?? 'no category';
      return err(new LlmError('refused', `the model refused (${category})`, { usage }));
    }
    if (message.stop_reason !== 'end_turn') {
      const reason = message.stop_reason ?? 'unknown';
      return err(new LlmError('bad_json', `the answer is not complete (${reason})`, { usage }));
    }
    // Thinking blocks can come first; the JSON is the last text block.
    const text = message.content.findLast((block) => block.type === 'text')?.text ?? '';
    try {
      return ok({ json: JSON.parse(text) as unknown, model: message.model, usage });
    } catch (error) {
      return err(new LlmError('bad_json', 'the answer is not JSON', { cause: error, usage }));
    }
  }

  private usageOf({ input_tokens, output_tokens }: Anthropic.Usage): LlmUsage {
    const prices: Price & { long?: Price } = PRICES[this.options.model];
    const price = input_tokens > LONG_PROMPT_TOKENS ? (prices.long ?? prices) : prices;
    const usd = (input_tokens * price.input + output_tokens * price.output) / 1_000_000;
    return {
      inputTokens: input_tokens,
      outputTokens: output_tokens,
      costInr: usd * this.options.usdToInr,
    };
  }
}

function toLlmError(error: unknown): LlmError {
  if (
    error instanceof Anthropic.APIUserAbortError ||
    error instanceof Anthropic.APIConnectionTimeoutError
  ) {
    return new LlmError('timeout', 'no answer in time', { cause: error });
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new LlmError('unavailable', 'could not connect', { cause: error });
  }
  if (error instanceof Anthropic.APIError) {
    // The status and type are enough to act on; the message can repeat parts of the request.
    const text = `HTTP ${error.status ?? 'unknown'} ${error.type ?? ''}`.trim();
    return new LlmError('unavailable', text, { cause: error });
  }
  return new LlmError('unavailable', 'the call failed', { cause: error });
}

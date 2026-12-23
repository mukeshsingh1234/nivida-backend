import type { Result } from '../utils/result';

export type LlmRequest = {
  /** Fixed instructions; the same for every call of one kind. */
  system: string;
  /** The data of this call. May hold untrusted text. */
  prompt: string;
  /** JSON Schema of the answer. */
  schema: Record<string, unknown>;
};

export type LlmAnswer = {
  /** Parsed JSON. Not trusted: the caller validates it. */
  json: unknown;
  /** The model that answered. */
  model: string;
  inputTokens: number;
  outputTokens: number;
};

/** The reasons of nivida_ai_extraction_failures_total. */
export type LlmFailure = 'bad_json' | 'timeout' | 'refused' | 'unavailable';

export class LlmError extends Error {
  constructor(
    readonly reason: LlmFailure,
    message: string,
    options: { cause?: unknown } = {},
  ) {
    super(message, options);
    this.name = 'LlmError';
  }
}

/** The AI provider behind one interface, so modules do not depend on which one is used. */
export interface LlmClient {
  /** Answers within about 2 minutes, own retries included. Never throws. */
  completeJson(request: LlmRequest): Promise<Result<LlmAnswer, LlmError>>;
}

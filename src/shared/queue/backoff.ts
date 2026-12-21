/** A job is dead after this many failed attempts (backend-lld.md, Queue Interface). */
export const MAX_ATTEMPTS = 5;

/** Wait before attempt 2, 3, 4 and 5: 30 s, 2 min, 10 min, 1 h. */
export const BACKOFF_MS = [30_000, 120_000, 600_000, 3_600_000];

export type RetryDecision = { kind: 'retry'; delayMs: number } | { kind: 'dead' };

/** What to do after attempt number `attempt` (1-based) failed with a retryable error. */
export function nextRetry(
  attempt: number,
  backoffMs: readonly number[] = BACKOFF_MS,
  maxAttempts: number = MAX_ATTEMPTS,
): RetryDecision {
  if (attempt >= maxAttempts) return { kind: 'dead' };
  const delayMs = backoffMs[Math.min(attempt, backoffMs.length) - 1] ?? backoffMs.at(-1) ?? 0;
  return { kind: 'retry', delayMs };
}

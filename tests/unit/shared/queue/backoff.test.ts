import { BACKOFF_MS, MAX_ATTEMPTS, nextRetry } from '../../../../src/shared/queue/backoff';

describe('nextRetry', () => {
  it('follows the LLD schedule: 30 s, 2 min, 10 min, 1 h', () => {
    expect([1, 2, 3, 4].map((attempt) => nextRetry(attempt))).toEqual([
      { kind: 'retry', delayMs: 30_000 },
      { kind: 'retry', delayMs: 120_000 },
      { kind: 'retry', delayMs: 600_000 },
      { kind: 'retry', delayMs: 3_600_000 },
    ]);
  });

  it('makes the job dead after the 5th failed attempt', () => {
    expect(MAX_ATTEMPTS).toBe(5);
    expect(nextRetry(5)).toEqual({ kind: 'dead' });
    expect(nextRetry(9)).toEqual({ kind: 'dead' });
  });

  it('reuses the last delay when the schedule is shorter than the attempts', () => {
    expect(nextRetry(4, [10, 20], 10)).toEqual({ kind: 'retry', delayMs: 20 });
  });

  it('keeps one delay per retry', () => {
    expect(BACKOFF_MS).toHaveLength(MAX_ATTEMPTS - 1);
  });
});

import { retryAfterMs } from '../../../../src/shared/http/retry-after';

describe('retryAfterMs', () => {
  const now = new Date('2026-12-22T10:00:00Z');
  it('reads seconds and HTTP dates', () => {
    expect(retryAfterMs('120', now)).toBe(120_000);
    expect(retryAfterMs('Tue, 22 Dec 2026 10:00:30 GMT', now)).toBe(30_000);
  });
  it('is undefined when missing or unreadable', () => {
    expect(retryAfterMs(null, now)).toBeUndefined();
    expect(retryAfterMs('soon', now)).toBeUndefined();
  });
});

import {
  FEEDBACK_LINK_TTL_MS,
  signFeedbackToken,
  verifyFeedbackToken,
} from '../../../../src/modules/matcher/feedback-token';

const SECRET = 'unit-test-secret-of-at-least-32-characters';
const NOW = new Date('2026-12-20T00:00:00Z');
const claim = { userId: 812, tenderId: 90412, relevant: false, channel: 'email' as const };

describe('feedback links', () => {
  const token = signFeedbackToken(claim, SECRET, NOW);

  it('gives the claim back until it expires', () => {
    expect(verifyFeedbackToken(token, SECRET, NOW)).toEqual(claim);
    const later = new Date(NOW.getTime() + FEEDBACK_LINK_TTL_MS);
    expect(verifyFeedbackToken(token, SECRET, later)).toBeUndefined();
  });

  it('refuses a changed, foreign or broken token', () => {
    const [body, signature] = token.split('.') as [string, string];
    const other = JSON.stringify({ u: 1, t: 90412, r: 1, c: 'email', e: 9e15 });
    for (const bad of [
      `${Buffer.from(other).toString('base64url')}.${signature}`,
      `${body}.${signature.slice(1)}`,
      `${token}.x`,
      body,
      '',
    ]) {
      expect(verifyFeedbackToken(bad, SECRET, NOW)).toBeUndefined();
    }
    expect(verifyFeedbackToken(token, `${SECRET}x`, NOW)).toBeUndefined();
  });
});

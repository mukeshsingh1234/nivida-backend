import { createHmac, timingSafeEqual } from 'node:crypto';

import type { FeedbackChannel } from './matcher.types';

/** A feedback link works for 14 days (api-contracts.md, /f/{token}). */
export const FEEDBACK_LINK_TTL_MS = 14 * 86_400_000;

export type FeedbackClaim = {
  userId: number;
  tenderId: number;
  relevant: boolean;
  channel: FeedbackChannel;
};

/** The purpose is part of the key's use, so no other token of the app is a valid feedback link. */
const mac = (body: string, secret: string): Buffer =>
  createHmac('sha256', secret).update(`feedback-link:${body}`).digest();

export function signFeedbackToken(claim: FeedbackClaim, secret: string, now: Date): string {
  const { userId: u, tenderId: t, relevant, channel: c } = claim;
  const e = now.getTime() + FEEDBACK_LINK_TTL_MS;
  const body = Buffer.from(JSON.stringify({ u, t, r: relevant ? 1 : 0, c, e })).toString(
    'base64url',
  );
  return `${body}.${mac(body, secret).toString('base64url')}`;
}

/** The claim, or undefined when the token is changed, malformed or too old. */
export function verifyFeedbackToken(
  token: string,
  secret: string,
  now: Date,
): FeedbackClaim | undefined {
  const [body, signature, rest] = token.split('.');
  if (!body || !signature || rest !== undefined) return undefined;
  const given = Buffer.from(signature, 'base64url');
  const expected = mac(body, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  // Signed by us, so the shape is known.
  const { u, t, r, c, e } = JSON.parse(Buffer.from(body, 'base64url').toString()) as {
    u: number;
    t: number;
    r: number;
    c: FeedbackChannel;
    e: number;
  };
  return e > now.getTime() ? { userId: u, tenderId: t, relevant: r === 1, channel: c } : undefined;
}

import { createHmac, timingSafeEqual } from 'node:crypto';

const mac = (body: string, secret: string): Buffer =>
  createHmac('sha256', secret).update(`unsubscribe-link:${body}`).digest();

/** Carries the channel id and never expires: an old email must still work (notifier.md). */
export function signUnsubscribeToken(channelId: number, secret: string): string {
  const body = Buffer.from(JSON.stringify({ c: channelId })).toString('base64url');
  return `${body}.${mac(body, secret).toString('base64url')}`;
}

export function verifyUnsubscribeToken(token: string, secret: string): number | undefined {
  const [body, signature, rest] = token.split('.');
  if (!body || !signature || rest !== undefined) return undefined;
  const given = Buffer.from(signature, 'base64url');
  const expected = mac(body, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  return (JSON.parse(Buffer.from(body, 'base64url').toString()) as { c: number }).c;
}

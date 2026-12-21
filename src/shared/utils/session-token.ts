import jwt from 'jsonwebtoken';

import type { SessionUser, UserRole } from '../../types/session';

/** Session length: the nv_session cookie and its JWT live 7 days (api-contracts.md, Common rules). */
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const ALGORITHM = 'HS256';
const ROLES: readonly UserRole[] = ['user', 'admin'];

/** Signs the session JWT: { sub: user id, role }, HS256, 7 days. */
export function signSessionToken(user: SessionUser, secret: string): string {
  return jwt.sign({ role: user.role }, secret, {
    algorithm: ALGORITHM,
    subject: String(user.id),
    expiresIn: SESSION_TTL_SECONDS,
  });
}

/** The signed-in user, or undefined when the token is missing, expired, forged or malformed. */
export function verifySessionToken(token: string, secret: string): SessionUser | undefined {
  try {
    const claims = jwt.verify(token, secret, { algorithms: [ALGORITHM] });
    if (typeof claims === 'string') return undefined;
    const id = Number(claims.sub);
    const role = claims.role as UserRole;
    if (!Number.isSafeInteger(id) || id <= 0 || !ROLES.includes(role)) return undefined;
    return { id, role };
  } catch {
    return undefined;
  }
}

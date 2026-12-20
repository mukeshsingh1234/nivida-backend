import type { RequestHandler } from 'express';

import '../../types/express';
import { ForbiddenError, UnauthenticatedError } from '../utils/errors';
import { verifySessionToken } from '../utils/session-token';

export const SESSION_COOKIE = 'nv_session';

/**
 * Reads the nv_session cookie, verifies the JWT and puts { id, role } on res.locals.user.
 * No cookie, or an expired or invalid token: 401 UNAUTHENTICATED. Needs cookie-parser before it.
 */
export function requireAuth(secret: string): RequestHandler {
  return (req, res, next) => {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const token = cookies?.[SESSION_COOKIE];
    const user = typeof token === 'string' ? verifySessionToken(token, secret) : undefined;
    if (!user) {
      next(new UnauthenticatedError());
      return;
    }
    res.locals.user = user;
    next();
  };
}

/** After requireAuth: only role = admin passes, everyone else gets 403 FORBIDDEN. */
export function requireAdmin(): RequestHandler {
  return (_req, res, next) => {
    if (res.locals.user?.role !== 'admin') {
      next(new ForbiddenError());
      return;
    }
    next();
  };
}

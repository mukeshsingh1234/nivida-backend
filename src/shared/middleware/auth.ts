import type { RequestHandler } from 'express';

import '../../types/express';
import { UnauthenticatedError } from '../utils/errors';

export const SESSION_COOKIE = 'nv_session';

/**
 * STUB (Phase 1 task 1): only checks that the nv_session cookie is present and keeps it on
 * res.locals.sessionToken. Verifying the JWT and loading the user comes in task 3 (accounts).
 * Needs cookie-parser to run before it.
 */
export function requireAuth(): RequestHandler {
  return (req, res, next) => {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const token = cookies?.[SESSION_COOKIE];
    if (typeof token !== 'string' || token.length === 0) {
      next(new UnauthenticatedError());
      return;
    }
    res.locals.sessionToken = token;
    next();
  };
}

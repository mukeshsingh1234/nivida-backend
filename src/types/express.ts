// Typed values that middleware puts on res.locals. Imported for its side effect only.
import type { SessionUser } from './session';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Express declares Locals in a namespace
  namespace Express {
    interface Locals {
      /** Set by the request-id middleware on every request. */
      requestId: string;
      /** Set by requireAuth from the nv_session cookie. */
      user?: SessionUser;
    }
  }
}

export {};

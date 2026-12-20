// Typed values that middleware puts on res.locals. Imported for its side effect only.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Express declares Locals in a namespace
  namespace Express {
    interface Locals {
      /** Set by the request-id middleware on every request. */
      requestId: string;
      /** Raw nv_session cookie, set by the auth middleware. Verified in Phase 1 task 3. */
      sessionToken?: string;
    }
  }
}

export {};

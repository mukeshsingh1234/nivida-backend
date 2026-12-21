import { rateLimit } from 'express-rate-limit';
import type { Request, RequestHandler } from 'express';

import { RateLimitedError } from '../utils/errors';

export type RateLimitOptions = {
  windowMs: number;
  limit: number;
  /** Message from api-contracts.md for this endpoint; defaults to the RATE_LIMITED message. */
  message?: string;
  /** What to count by; defaults to the client IP. For example the email for OTP requests. */
  key?: (req: Request) => string;
  /** Called each time a request is refused, for example to count it in a metric. */
  onLimited?: (req: Request) => void;
};

/**
 * express-rate-limit with our error format: over the limit, the request goes to the error
 * middleware as 429 RATE_LIMITED with a Retry-After header.
 */
export function createRateLimit(options: RateLimitOptions): RequestHandler {
  return rateLimit({
    windowMs: options.windowMs,
    limit: options.limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    ...(options.key ? { keyGenerator: options.key } : {}),
    handler: (req, _res, next) => {
      options.onLimited?.(req);
      const resetTime = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit
        ?.resetTime;
      const retryAfterSeconds = resetTime
        ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
        : Math.ceil(options.windowMs / 1000);
      next(new RateLimitedError(retryAfterSeconds, options.message));
    },
  });
}

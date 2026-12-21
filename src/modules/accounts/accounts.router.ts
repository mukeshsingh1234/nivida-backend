import { Router } from 'express';
import type { Response } from 'express';

import { requireAuth, SESSION_COOKIE } from '../../shared/middleware/auth';
import { createRateLimit } from '../../shared/middleware/rate-limit';
import { validate } from '../../shared/middleware/validate-request';
import { SESSION_TTL_SECONDS } from '../../shared/utils/session-token';
import { toIsoUtc } from '../../shared/utils/time';
import { otpRequestSchema, otpVerifySchema, updateMeSchema } from './accounts.schemas';
import type { OtpRequestInput, OtpVerifyInput, UpdateMeInput } from './accounts.schemas';
import type { AccountsService, User } from './accounts.service';

const HOUR_MS = 60 * 60_000;
const OTP_RATE_MESSAGE = 'Too many codes requested. Try again after an hour.';
const OTP_SENT_MESSAGE = 'If this email can sign in, we have sent a 6-digit code.';

/** nv_session: HttpOnly, Secure, SameSite=Lax, 7 days (api-contracts.md, Common rules). */
const COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' } as const;

const meBody = (user: User) => ({
  id: user.id,
  email: user.email,
  name: user.name,
  phone: user.phone,
  role: user.role,
  created_at: toIsoUtc(user.createdAt),
});

/** The signed-in user; requireAuth has run before every handler that calls this. */
const userId = (res: Response): number => res.locals.user?.id ?? 0;

export type AccountsRouterDeps = {
  service: AccountsService;
  jwtSecret: string;
  onOtpRateLimited: () => void;
};

/** /auth and /me (api-contracts.md, Accounts). */
export function createAccountsRouter({
  service,
  jwtSecret,
  onOtpRateLimited,
}: AccountsRouterDeps): Router {
  const router = Router();
  const auth = requireAuth(jwtSecret);

  router.post(
    '/auth/otp/request',
    validate({ body: otpRequestSchema }),
    createRateLimit({
      windowMs: HOUR_MS,
      limit: 20,
      message: OTP_RATE_MESSAGE,
      onLimited: onOtpRateLimited,
    }),
    createRateLimit({
      windowMs: HOUR_MS,
      limit: 5,
      message: OTP_RATE_MESSAGE,
      key: (req) => (req.body as OtpRequestInput).email,
      onLimited: onOtpRateLimited,
    }),
    async (req, res, next) => {
      const { email } = req.body as OtpRequestInput;
      const result = await service.requestOtp(email);
      result.match(
        ({ expiresIn }) =>
          res.status(202).json({ message: OTP_SENT_MESSAGE, expires_in: expiresIn }),
        next,
      );
    },
  );

  router.post('/auth/otp/verify', validate({ body: otpVerifySchema }), async (req, res, next) => {
    const { email, code } = req.body as OtpVerifyInput;
    const result = await service.verifyOtp(email, code);
    result.match(({ user, isNew, token }) => {
      res.cookie(SESSION_COOKIE, token, { ...COOKIE_OPTIONS, maxAge: SESSION_TTL_SECONDS * 1000 });
      res.status(200).json({
        user: { id: user.id, email: user.email, name: user.name, role: user.role },
        is_new: isNew,
      });
    }, next);
  });

  router.post('/auth/logout', auth, (_req, res) => {
    res.clearCookie(SESSION_COOKIE, COOKIE_OPTIONS);
    res.status(204).end();
  });

  router.get('/me', auth, async (_req, res, next) => {
    const result = await service.getMe(userId(res));
    result.match((user) => res.json(meBody(user)), next);
  });

  router.patch('/me', auth, validate({ body: updateMeSchema }), async (req, res, next) => {
    const result = await service.updateMe(userId(res), req.body as UpdateMeInput);
    result.match((user) => res.json(meBody(user)), next);
  });

  return router;
}

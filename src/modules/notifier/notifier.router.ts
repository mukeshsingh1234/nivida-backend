import { Router, urlencoded } from 'express';

import { validate } from '../../shared/middleware/validate-request';
import { unsubscribeParamsSchema, unsubscribeSchema } from './notifier.schemas';
import type {
  UnsubscribeInfo,
  UnsubscribeInput,
  UnsubscribeParams,
  UnsubscribeResult,
} from './notifier.schemas';
import type { NotifierService } from './notifier.service';

const CHANNEL_NAMES = { email: 'email', whatsapp: 'WhatsApp number' } as const;

/** /u/{token}: works without a session, the token is the permission (api-contracts.md). */
export function createNotifierRouter(service: NotifierService): Router {
  const router = Router();

  router.get('/u/:token', validate({ params: unsubscribeParamsSchema }), async (req, res, next) => {
    const { token } = req.params as UnsubscribeParams;
    const result = await service.readUnsubscribeLink(token);
    result.match(
      ({ channel, maskedAddress }) =>
        res.json({
          channel: { type: channel.type, address: maskedAddress },
          already_unsubscribed: !channel.enabled,
        } satisfies UnsubscribeInfo),
      next,
    );
  });

  router.post(
    '/u/:token',
    // Mail clients send the one-click body as a form.
    urlencoded({ extended: false, limit: '1kb' }),
    validate({ params: unsubscribeParamsSchema, body: unsubscribeSchema }),
    async (req, res, next) => {
      const { token } = req.params as UnsubscribeParams;
      const input = req.body as UnsubscribeInput;
      const via = input['List-Unsubscribe'] === undefined ? 'link' : 'list_header';
      const result = await service.unsubscribe(token, input.scope, via);
      result.match((channel) => {
        const where = input.scope === 'all' ? '' : ` on this ${CHANNEL_NAMES[channel.type]}`;
        res.json({
          message: `You won't get Nivida alerts${where} any more. You can turn them on again in Settings.`,
        } satisfies UnsubscribeResult);
      }, next);
    },
  );

  return router;
}

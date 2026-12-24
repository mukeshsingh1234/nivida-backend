import type { Endpoint } from '../../shared/utils/openapi';
import {
  unsubscribeInfoSchema,
  unsubscribeParamsSchema,
  unsubscribeResultSchema,
  unsubscribeSchema,
} from './notifier.schemas';

/** The endpoints of notifier.router.ts for the OpenAPI document. */
export const notifierEndpoints: Endpoint[] = [
  {
    method: 'get',
    path: '/u/{token}',
    summary: 'What an unsubscribe link is about; stops nothing',
    auth: 'public',
    params: unsubscribeParamsSchema,
    response: { status: 200, schema: unsubscribeInfoSchema },
    errors: ['UNSUBSCRIBE_LINK_INVALID'],
  },
  {
    method: 'post',
    path: '/u/{token}',
    summary: 'Stop alerts; mail clients send List-Unsubscribe=One-Click as a form',
    auth: 'public',
    params: unsubscribeParamsSchema,
    body: unsubscribeSchema.meta({ id: 'UnsubscribeInput' }),
    response: { status: 200, schema: unsubscribeResultSchema },
    errors: ['UNSUBSCRIBE_LINK_INVALID'],
  },
];

import { z } from 'zod';

/** Payload of match.found (architecture.md, Event Model). */
const matchFields = {
  user_id: z.number().int().positive(),
  tender_id: z.number().int().positive(),
  reasons: z.array(z.string()),
};
export const matchFoundSchema = z.discriminatedUnion('kind', [
  z.object({ ...matchFields, kind: z.literal('new') }),
  z.object({
    ...matchFields,
    kind: z.literal('amendment'),
    version_no: z.number().int().positive(),
  }),
]);

export const unsubscribeParamsSchema = z.object({ token: z.string().max(500) });

/** From the web app { scope }, or List-Unsubscribe=One-Click from a mail client. */
export const unsubscribeSchema = z.object({
  scope: z.enum(['channel', 'all'], { error: 'scope must be channel or all.' }).default('channel'),
  'List-Unsubscribe': z.string().optional(),
});

export type UnsubscribeParams = z.infer<typeof unsubscribeParamsSchema>;
export type UnsubscribeInput = z.infer<typeof unsubscribeSchema>;

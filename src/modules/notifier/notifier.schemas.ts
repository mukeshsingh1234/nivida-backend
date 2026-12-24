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

/** Payload of digest.scheduled: the digest of one channel on one day (YYYY-MM-DD). */
export const digestScheduledSchema = z.object({
  channel_id: z.number().int().positive(),
  day: z.iso.date(),
});

export const unsubscribeParamsSchema = z.object({ token: z.string().max(500) });

/** From the web app { scope }, or List-Unsubscribe=One-Click from a mail client. */
export const unsubscribeSchema = z.object({
  scope: z.enum(['channel', 'all'], { error: 'scope must be channel or all.' }).default('channel'),
  'List-Unsubscribe': z.string().optional(),
});

export type UnsubscribeParams = z.infer<typeof unsubscribeParamsSchema>;
export type UnsubscribeInput = z.infer<typeof unsubscribeSchema>;

// Response bodies. The router's bodies are checked against these types.

export const unsubscribeInfoSchema = z
  .object({
    channel: z.object({
      type: z.enum(['email', 'whatsapp']),
      address: z.string().describe('Masked: o***@sharmabuilders.in'),
    }),
    already_unsubscribed: z.boolean(),
  })
  .meta({ id: 'UnsubscribeInfo' });
export const unsubscribeResultSchema = z
  .object({ message: z.string() })
  .meta({ id: 'UnsubscribeResult' });

export type UnsubscribeInfo = z.infer<typeof unsubscribeInfoSchema>;
export type UnsubscribeResult = z.infer<typeof unsubscribeResultSchema>;

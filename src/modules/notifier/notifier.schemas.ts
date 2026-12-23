import { z } from 'zod';

/** Payload of match.found (architecture.md, Event Model). */
export const matchFoundSchema = z.object({
  user_id: z.number().int().positive(),
  tender_id: z.number().int().positive(),
  reasons: z.array(z.string()),
  kind: z.enum(['new', 'amendment']),
});

export const unsubscribeParamsSchema = z.object({ token: z.string().max(500) });

/** From the web app { scope }, or List-Unsubscribe=One-Click from a mail client. */
export const unsubscribeSchema = z.object({
  scope: z.enum(['channel', 'all'], { error: 'scope must be channel or all.' }).default('channel'),
  'List-Unsubscribe': z.string().optional(),
});

export type UnsubscribeParams = z.infer<typeof unsubscribeParamsSchema>;
export type UnsubscribeInput = z.infer<typeof unsubscribeSchema>;

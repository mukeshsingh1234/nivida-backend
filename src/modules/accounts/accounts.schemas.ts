import { z } from 'zod';

// Messages are the ones in api-contracts.md (Accounts). Changing a schema changes the API.

const EMAIL_MESSAGE = 'Enter a valid email address.';
const CODE_MESSAGE = 'The code must be 6 digits.';
const PHONE_MESSAGE = 'Enter a 10-digit mobile number.';

/** Trimmed and lower-cased, so rate limits and lookups see one spelling of each address. */
const email = z
  .string({ error: EMAIL_MESSAGE })
  .trim()
  .toLowerCase()
  .pipe(z.email(EMAIL_MESSAGE).max(254, EMAIL_MESSAGE));

/**
 * Indian mobile number, stored in E.164 (+919876543210).
 * Accepts 9876543210, 919876543210 and +919876543210, with spaces or dashes.
 */
const phone = z
  .string({ error: PHONE_MESSAGE })
  .transform((value) => value.replace(/[\s-]/g, ''))
  .pipe(z.string().regex(/^(\+?91)?[6-9]\d{9}$/, PHONE_MESSAGE))
  .transform((value) => `+91${value.slice(-10)}`);

export const otpRequestSchema = z.object({ email });

export const otpVerifySchema = z.object({
  email,
  code: z.string({ error: CODE_MESSAGE }).regex(/^\d{6}$/, CODE_MESSAGE),
});

/** All fields optional; null clears a field. */
export const updateMeSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Enter your name.')
    .max(100, 'Name can be at most 100 characters.')
    .nullable()
    .optional(),
  phone: phone.nullable().optional(),
});

export type OtpRequestInput = z.infer<typeof otpRequestSchema>;
export type OtpVerifyInput = z.infer<typeof otpVerifySchema>;
export type UpdateMeInput = z.infer<typeof updateMeSchema>;

/** Path parameter of /me/channels/{id}. */
export const channelIdParamsSchema = z.object({
  id: z.coerce
    .number({ error: 'Channel id must be a positive whole number.' })
    .int('Channel id must be a positive whole number.')
    .positive('Channel id must be a positive whole number.'),
});

/** POST /me/channels. WhatsApp comes with the notifier. */
export const addChannelSchema = z.object({
  type: z.literal('email', { error: 'WhatsApp alerts are not available yet. Add an email.' }),
  address: email,
});

export const verifyChannelSchema = z.object({
  code: z.string({ error: CODE_MESSAGE }).regex(/^\d{6}$/, CODE_MESSAGE),
});

export type AddChannelInput = z.infer<typeof addChannelSchema>;
export type VerifyChannelInput = z.infer<typeof verifyChannelSchema>;

/** PATCH /me/channels/{id}: turn alerts on this channel off or on. */
export const updateChannelSchema = z.object({
  enabled: z.boolean({ error: 'enabled must be true or false.' }),
});

export type ChannelIdParams = z.infer<typeof channelIdParamsSchema>;
export type UpdateChannelInput = z.infer<typeof updateChannelSchema>;

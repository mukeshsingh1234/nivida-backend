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
const mobile = (message: string) =>
  z
    .string({ error: message })
    .transform((value) => value.replace(/[\s-]/g, ''))
    .pipe(z.string().regex(/^(\+?91)?[6-9]\d{9}$/, message))
    .transform((value) => `+91${value.slice(-10)}`);
const phone = mobile(PHONE_MESSAGE);
const whatsapp = mobile('Enter a valid WhatsApp number.');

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

const alertTiming = z
  .enum(['instant', 'daily'], { error: 'timing must be instant or daily.' })
  .meta({ id: 'AlertTiming' });

/** PATCH /me/channels/{id}: turn alerts on this channel off or on, or change when they come. */
export const updateChannelSchema = z
  .object({
    enabled: z.boolean({ error: 'enabled must be true or false.' }).optional(),
    timing: alertTiming.optional(),
  })
  .refine(({ enabled, timing }) => enabled !== undefined || timing !== undefined, {
    path: ['enabled'],
    message: 'Send enabled, timing or both.',
  });

/** POST /me/channels. The address is checked for the type that was chosen. */
export const addChannelSchema = z.discriminatedUnion(
  'type',
  [
    z.object({ type: z.literal('email'), address: email }),
    z.object({ type: z.literal('whatsapp'), address: whatsapp }),
  ],
  { error: 'type must be email or whatsapp.' },
);

export const verifyChannelSchema = z.object({
  code: z.string({ error: CODE_MESSAGE }).regex(/^\d{6}$/, CODE_MESSAGE),
});

export type AddChannelInput = z.infer<typeof addChannelSchema>;
export type VerifyChannelInput = z.infer<typeof verifyChannelSchema>;
export type ChannelIdParams = z.infer<typeof channelIdParamsSchema>;
export type UpdateChannelInput = z.infer<typeof updateChannelSchema>;

// Response bodies. The router's bodies are checked against these types.

const role = z.enum(['user', 'admin']).meta({ id: 'UserRole' });
const channelType = z.enum(['email', 'whatsapp']).meta({ id: 'ChannelType' });
const nullableTime = z.iso.datetime().nullable();
const channelId = z.number().int();

export const otpRequestResultSchema = z
  .object({ message: z.string(), expires_in: z.number().int().describe('Seconds.') })
  .meta({ id: 'OtpRequestResult' });
export const otpVerifyResultSchema = z
  .object({
    user: z.object({
      id: z.number().int(),
      email: z.string(),
      name: z.string().nullable(),
      role,
    }),
    is_new: z.boolean().describe('First sign-in: the app opens onboarding.'),
  })
  .meta({ id: 'OtpVerifyResult' });
export const meSchema = z
  .object({
    id: z.number().int(),
    email: z.string(),
    name: z.string().nullable(),
    phone: z.string().nullable(),
    role,
    created_at: z.iso.datetime(),
  })
  .meta({ id: 'Me' });

const channelState = {
  id: channelId,
  type: channelType,
  verified: z.boolean(),
  enabled: z.boolean(),
};
const settings = {
  timing: alertTiming,
  unsubscribed_at: nullableTime,
  unsubscribed_via: z
    .enum(['link', 'list_header', 'whatsapp_stop', 'spam_complaint', 'settings'])
    .nullable(),
};
export const channelSchema = z
  .object({ ...channelState, address: z.string(), ...settings })
  .meta({ id: 'Channel' });
export const channelListSchema = z
  .object({ items: z.array(channelSchema) })
  .meta({ id: 'ChannelList' });
export const channelAddedSchema = z.object(channelState).meta({ id: 'ChannelAdded' });
export const channelStateSchema = z
  .object({ ...channelState, ...settings })
  .meta({ id: 'ChannelState' });
export const channelVerifiedSchema = z
  .object({ id: channelId, verified: z.boolean(), enabled: z.boolean() })
  .meta({ id: 'ChannelVerified' });

export type OtpRequestResult = z.infer<typeof otpRequestResultSchema>;
export type OtpVerifyResult = z.infer<typeof otpVerifyResultSchema>;
export type MeBody = z.infer<typeof meSchema>;
export type ChannelBody = z.infer<typeof channelSchema>;
export type ChannelList = z.infer<typeof channelListSchema>;
export type ChannelAdded = z.infer<typeof channelAddedSchema>;
export type ChannelState = z.infer<typeof channelStateSchema>;
export type ChannelVerified = z.infer<typeof channelVerifiedSchema>;

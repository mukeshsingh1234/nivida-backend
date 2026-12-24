import type { UserRole } from '../../types/session';

export type User = {
  id: number;
  email: string;
  name: string | null;
  phone: string | null;
  role: UserRole;
  createdAt: Date;
};

export type OtpRecord = {
  email: string;
  codeHash: string;
  expiresAt: Date;
  failedAttempts: number;
  lockedUntil: Date | null;
};

export type ChannelType = 'email' | 'whatsapp';

/** When alerts are sent: at once, or together in one email a day. */
export type AlertTiming = 'instant' | 'daily';

/** How a channel was turned off (alert_channels.unsubscribed_via, notifier.md Unsubscribe). */
export type UnsubscribeVia =
  'link' | 'list_header' | 'whatsapp_stop' | 'spam_complaint' | 'settings';

export type AlertChannel = {
  id: number;
  userId: number;
  type: ChannelType;
  address: string;
  verified: boolean;
  enabled: boolean;
  timing: AlertTiming;
  /** Null while the channel is on. */
  unsubscribedAt: Date | null;
  unsubscribedVia: UnsubscribeVia | null;
};

export type ChannelType = 'email' | 'whatsapp';

export type AlertMessage = {
  title: string;
  department: string;
  value: number | null;
  closingAt: Date | null;
  reasons: string[];
  /** What changed, in an alert about a change; null for a new tender. */
  change: string | null;
  tenderUrl: string;
  relevantUrl: string;
  notRelevantUrl: string;
  /** Page where the user stops alerts. */
  unsubscribeUrl: string;
  /** Target of the one-click List-Unsubscribe header. */
  oneClickUrl: string;
};

export type SendResult =
  { outcome: 'sent' } | { outcome: 'temporary_error' | 'permanent_error'; error: string };

/** One way to reach a user. A new channel is one more class that implements this. */
export interface AlertChannel {
  readonly type: ChannelType;
  send(address: string, message: AlertMessage): Promise<SendResult>;
}

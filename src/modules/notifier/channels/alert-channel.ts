export type ChannelType = 'email' | 'whatsapp';

/** One tender in an alert or a digest. */
export type TenderMessage = {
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
};

/** Every message can be stopped. */
export type UnsubscribeLinks = {
  /** Page where the user stops alerts. */
  unsubscribeUrl: string;
  /** Target of the one-click List-Unsubscribe header. */
  oneClickUrl: string;
};

export type AlertMessage = TenderMessage & UnsubscribeLinks;

/** All tenders of one day in one message. */
export type DigestMessage = UnsubscribeLinks & {
  tenders: TenderMessage[];
  /** Tenders that did not fit in the message. */
  more: number;
  dashboardUrl: string;
};

export type SendResult =
  { outcome: 'sent' } | { outcome: 'temporary_error' | 'permanent_error'; error: string };

/** One way to reach a user. A new channel is one more class that implements this. */
export interface AlertChannel {
  readonly type: ChannelType;
  send(address: string, message: AlertMessage): Promise<SendResult>;
  sendDigest(address: string, digest: DigestMessage): Promise<SendResult>;
}

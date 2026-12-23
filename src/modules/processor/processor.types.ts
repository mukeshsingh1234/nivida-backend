import type { TenderStatus } from './tender-status';

/** A raw tender after the normalize stage. */
export type NormalizedTender = {
  sourceId: number;
  externalId: string;
  title: string;
  organisation: string;
  /** State code (UK, UP, ...), or null when the organisation does not name exactly one state. */
  state: string | null;
  closingAt: Date | null;
  fingerprint: string;
  url: string | null;
  documentUrls: string[];
  collectedAt: Date;
};

/** A stored tender with what its source last showed. */
export type StoredTender = {
  id: number;
  status: TenderStatus;
  title: string;
  organisation: string;
  state: string | null;
  closingAt: Date | null;
  fingerprint: string;
  url: string | null;
  documentUrls: string[];
  lastSeenAt: Date;
};

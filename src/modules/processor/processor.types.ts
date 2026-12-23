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

/** One entry of tender_versions.changes_json. text is shown to users. */
export type TenderChange = {
  field: 'closing_at' | 'title' | 'organisation' | 'documents';
  text: string;
};

/** tender_documents.protection_status; password_supplied is not used yet. */
export type ProtectionStatus =
  'readable' | 'protected' | 'password_supplied' | 'login_required' | 'failed';

/** What is saved about a document after its download. */
export type DocumentResult = {
  protectionStatus: ProtectionStatus;
  /** Key in object storage; null when there is no file to keep. */
  storagePath: string | null;
  sha256: string | null;
  sizeBytes: number | null;
};

/** The checked result of the AI stage (tender_ai). */
export type TenderAi = {
  summary: string | null;
  /** The JSON of architecture.md, AI Extraction Model. */
  fields: Record<string, unknown>;
  schemaVersion: number;
  model: string;
  /** Fills columns of tenders that the portal's list left empty. */
  listing: {
    state: string | null;
    district: string | null;
    valueInr: number | null;
    emdInr: number | null;
    publishedAt: Date | null;
    closingAt: Date | null;
  };
};

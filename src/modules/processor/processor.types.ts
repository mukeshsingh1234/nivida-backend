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

/** One line of the change list of a version (tender_versions.changes_json). */
export type TenderChange = { field: string; text: string };

/** A tender as GET /tenders/{id} shows it. */
export type TenderDetail = {
  id: number;
  title: string;
  organisation: string;
  state: string | null;
  valueInr: number | null;
  emdInr: number | null;
  publishedAt: Date | null;
  closingAt: Date | null;
  status: TenderStatus;
  summary: string | null;
  /** tender_ai.fields_json, or null when the AI has not read the tender. */
  fields: Record<string, unknown> | null;
  documents: { url: string; protection: ProtectionStatus }[];
  sources: { portal: string; url: string }[];
  amendments: { at: Date; changes: TenderChange[] }[];
};

export type MatchFilter = {
  states?: string[] | undefined;
  types?: string[] | undefined;
  minValue?: number | undefined;
  maxValue?: number | undefined;
  closingBefore?: Date | undefined;
  ids?: number[] | undefined;
};

/** What the matcher needs to know about a tender. */
export type MatchTender = {
  id: number;
  title: string;
  organisation: string;
  state: string | null;
  district: string | null;
  valueInr: number | null;
  closingAt: Date | null;
  createdAt: Date;
  status: 'open' | 'amended';
  /** Summary, category and keywords from the AI; empty without it. */
  about: string;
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

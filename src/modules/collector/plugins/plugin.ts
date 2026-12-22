import type { ResponseStatus, SourceType } from '../collector.types';

/** What a plugin needs to know about a source (collector.md, Plugin Interface). */
export type PluginSource = {
  id: number;
  name: string;
  type: SourceType;
  baseUrl: string;
  settings: Record<string, unknown>;
};

/** One tender row as read from the portal, before the processor cleans it. */
export type RawTender = {
  externalId: string;
  title: string;
  organisation: string;
  /** As written on the portal; the processor parses it. */
  closingAt: string | null;
  detailUrl: string | null;
  documentUrls: string[];
};

export type FetchResult = {
  /** The response classifier's result for the run. */
  status: ResponseStatus;
  tenders: RawTender[];
  httpStatus?: number;
  retryAfterMs?: number;
  /** Short reason for a failed fetch, shown to admins. Never secrets or whole pages. */
  error?: string;
};

export type HealthStatus = 'ok' | 'down' | 'blocked';

export interface CollectorPlugin {
  type: SourceType;
  /** Tenders seen since the last good run. Must not throw for portal problems: return a status. */
  fetch(source: PluginSource, since: Date | null): Promise<FetchResult>;
  health(source: PluginSource): Promise<HealthStatus>;
}

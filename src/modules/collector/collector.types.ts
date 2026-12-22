export type SourceType = 'website' | 'api_json' | 'rss' | 'browser';

/** Run status shown to admins and in nivida_collector_runs_total. */
export type RunStatus = 'ok' | 'failed' | 'blocked' | 'layout_changed';

/** What the response classifier saw (collector.md, Handling Bot Detection). */
export type ResponseStatus =
  'ok' | 'rate_limited' | 'js_required' | 'blocked' | 'captcha' | 'layout_changed' | 'error';

export type Source = {
  id: number;
  name: string;
  type: SourceType;
  baseUrl: string;
  settings: Record<string, unknown>;
  schedule: string;
  active: boolean;
  /** Null while paused. */
  nextRunAt: Date | null;
  /** Null before the first good run. */
  lastSuccessAt: Date | null;
  /** The newest run, or null before the first run. */
  lastRun: { status: RunStatus; found: number; new: number } | null;
};

export type NewSource = {
  name: string;
  type: SourceType;
  baseUrl: string;
  settings: Record<string, unknown>;
  schedule: string;
};

export type CollectionRun = {
  id: number;
  startedAt: Date;
  finishedAt: Date;
  status: RunStatus;
  detail: ResponseStatus | null;
  found: number;
  new: number;
  error: string | null;
};

/** Position in the newest-first runs list. */
export type RunCursor = { startedAt: Date; id: number };

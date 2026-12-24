export type SourceType = 'website' | 'api_json' | 'rss' | 'browser';

/** Run status shown to admins and in nivida_collector_runs_total. */
export const RUN_STATUSES = ['ok', 'failed', 'blocked', 'layout_changed'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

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

/** A source the scheduler has claimed for a run. */
export type DueSource = {
  id: number;
  name: string;
  type: SourceType;
  baseUrl: string;
  settings: Record<string, unknown>;
  schedule: string;
  /** finished_at of the last good run; plugins fetch what is new since then. */
  lastSuccessAt: Date | null;
  /** The breaker had paused this source: the run is its test run. */
  isBreakerTest: boolean;
};

/** When the circuit breaker opens and how long it pauses a source (collector.md). */
export type BreakerRules = { maxFailures: number; pauseMs: number; maxPauseMs: number };

/** A finished run, written to collection_runs in one row. */
export type NewRun = {
  sourceId: number;
  startedAt: Date;
  finishedAt: Date;
  status: RunStatus;
  detail: ResponseStatus | null;
  retried: boolean;
  found: number;
  new: number;
  httpStatus: number | null;
  error: string | null;
};

/** The source after a run: whether it is still active and its failures in a row. */
export type SourceAfterRun = {
  active: boolean;
  consecutiveFailures: number;
  /** The next test run while the breaker has paused the source, otherwise null. */
  breakerRetryAt: Date | null;
};

import type { DbClient } from '../../database/db';
import type { Result } from '../utils/result';

/**
 * Every queue topic. Names are <module>.<event> in past tense (coding guidelines Section 2);
 * the list is the Event Model table in architecture.md. Add a topic there first.
 */
export const TOPICS = [
  'tender.collected',
  'tender.created',
  'tender.amended',
  'profile.saved',
  'match.found',
  'digest.scheduled',
  'feedback.received',
  'notification.failed',
] as const;

export type Topic = (typeof TOPICS)[number];

/** Payloads carry ids, not whole objects, plus a correlation_id for the logs. */
export type JobPayload = { correlation_id: string } & Record<string, unknown>;

export type Job = {
  id: number;
  topic: Topic;
  group: string;
  payload: JobPayload;
  /** 1 on the first run, 2 on the first retry, and so on. */
  attempt: number;
};

/**
 * What a handler returns when it fails.
 * retryable: try again later with back-off (timeouts, rate limits, database errors).
 * permanent: retrying cannot help (bad payload, missing data), so the job goes straight to dead.
 * A handler that throws is treated as retryable.
 */
export class JobError extends Error {
  constructor(
    readonly kind: 'retryable' | 'permanent',
    message: string,
    options: { cause?: unknown } = {},
  ) {
    super(message, options);
    this.name = 'JobError';
  }

  static retryable(message: string, cause?: unknown): JobError {
    return new JobError('retryable', message, { cause });
  }

  static permanent(message: string, cause?: unknown): JobError {
    return new JobError('permanent', message, { cause });
  }
}

/** Must be idempotent: the same job can run more than once (at-least-once delivery). */
export type JobHandler = (job: Job) => Promise<Result<void, JobError>>;

export interface Queue {
  /** Writes the job. Pass tx to write it in the same transaction as the data change. */
  publish(topic: Topic, payload: JobPayload, tx?: DbClient): Promise<void>;
  /** Each group gets its own copy of every job on the topic. Call before start(). */
  subscribe(topic: Topic, group: string, handler: JobHandler): void;
  /** Loads pending jobs from the table and starts dispatching. */
  start(): Promise<void>;
  /** Stops taking new jobs and waits for the running ones to finish. */
  stop(): Promise<void>;
}

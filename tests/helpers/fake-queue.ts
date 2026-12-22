import type { DbClient } from '../../src/database/db';
import type { JobHandler, JobPayload, Queue, Topic } from '../../src/shared/queue/queue';

/** Records published jobs in memory. Subscribing and dispatching do nothing. */
export class FakeQueue implements Queue {
  published: { topic: Topic; payload: JobPayload; inTransaction: boolean }[] = [];

  publish(topic: Topic, payload: JobPayload, tx?: DbClient): Promise<void> {
    this.published.push({ topic, payload, inTransaction: tx !== undefined });
    return Promise.resolve();
  }

  subscribe(_topic: Topic, _group: string, _handler: JobHandler): void {}

  start(): Promise<void> {
    return Promise.resolve();
  }

  stop(): Promise<void> {
    return Promise.resolve();
  }
}

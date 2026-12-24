import type { Router } from 'express';
import type { Registry } from 'prom-client';

import type { Db } from '../../database/db';
import type { Mailer } from '../../shared/email/mailer';
import type { Queue } from '../../shared/queue/queue';
import { createEmailChannel } from './channels/email';
import { createDigestTimer } from './digest-timer';
import type { DigestTimer } from './digest-timer';
import { createNotifierMetrics } from './notifier.metrics';
import { NotifierRepository } from './notifier.repository';
import { createNotifierRouter } from './notifier.router';
import { NotifierService } from './notifier.service';
import type { NotifierServiceDeps } from './notifier.service';

export { notifierEndpoints } from './notifier.openapi';
export type { NotifierService } from './notifier.service';

export type NotifierModuleDeps = {
  queue: Queue;
  registry: Registry;
  mailer: Mailer;
} & Pick<
  NotifierServiceDeps,
  'accounts' | 'tenders' | 'matcher' | 'webUrl' | 'apiUrl' | 'linkSecret' | 'now'
>;
export type NotifierModule = {
  router: Router;
  service: NotifierService;
  digests: DigestTimer;
};

/** Wires the notifier module and subscribes it to match.found and digest.scheduled. Call before queue.start(). */
export function createNotifierModule(
  db: Db,
  { queue, registry, mailer, ...deps }: NotifierModuleDeps,
): NotifierModule {
  const service = new NotifierService({
    ...deps,
    db,
    queue,
    repo: new NotifierRepository(db),
    metrics: createNotifierMetrics(registry),
    channels: [createEmailChannel(mailer)],
  });
  queue.subscribe('match.found', 'notifier', (job) => service.handleMatch(job));
  queue.subscribe('digest.scheduled', 'notifier', (job) => service.handleDigest(job));
  return { router: createNotifierRouter(service), service, digests: createDigestTimer(service) };
}

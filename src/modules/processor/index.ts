import type { Registry } from 'prom-client';

import type { Db } from '../../database/db';
import type { Queue } from '../../shared/queue/queue';
import type { LlmClient } from '../../shared/ai/llm.client';
import type { SiteLimiter } from '../../shared/http/site-limiter';
import type { ObjectStore } from '../../shared/storage/object-store';
import { createProcessorMetrics } from './processor.metrics';
import { ProcessorRepository } from './processor.repository';
import { ProcessorService } from './processor.service';
import { createDocumentFetcher } from './stages/download-documents';
import type { DocumentFetcherDeps } from './stages/download-documents';
import { createTextExtractor } from './stages/extract-text';

export type { ProcessorService, TenderDetail, TenderView } from './processor.service';

export type ProcessorModuleDeps = {
  queue: Queue;
  registry: Registry;
  store: ObjectStore;
  /** The limiter the collector plugins use, so one portal sees one request rate. */
  siteLimiter: SiteLimiter;
  /** Not given until an AI provider is chosen: tenders then stay received. */
  llm?: LlmClient;
} & Pick<DocumentFetcherDeps, 'allowAddress'>;
export type ProcessorModule = { service: ProcessorService };

/** Wires the processor module and subscribes it to tender.collected. Call before queue.start(). */
export function createProcessorModule(db: Db, deps: ProcessorModuleDeps): ProcessorModule {
  const service = new ProcessorService({
    db,
    repo: new ProcessorRepository(db),
    queue: deps.queue,
    metrics: createProcessorMetrics(deps.registry),
    extractText: createTextExtractor(deps.store),
    ...(deps.llm ? { llm: deps.llm } : {}),
    fetchDocument: createDocumentFetcher({
      limiter: deps.siteLimiter,
      store: deps.store,
      ...(deps.allowAddress ? { allowAddress: deps.allowAddress } : {}),
    }),
  });
  deps.queue.subscribe('tender.collected', 'processor', (job) => service.handleCollected(job));
  return { service };
}

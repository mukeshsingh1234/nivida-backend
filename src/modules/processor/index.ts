import type { Router } from 'express';
import type { Registry } from 'prom-client';

import type { Db } from '../../database/db';
import type { Queue } from '../../shared/queue/queue';
import type { LlmClient } from '../../shared/ai/llm.client';
import type { OcrClient } from '../../shared/ai/ocr.client';
import type { SiteLimiter } from '../../shared/http/site-limiter';
import type { ObjectStore } from '../../shared/storage/object-store';
import { createProcessorMetrics } from './processor.metrics';
import { createTenderRouter } from './processor.router';
import { ProcessorRepository } from './processor.repository';
import { ProcessorService } from './processor.service';
import { createDocumentFetcher } from './stages/download-documents';
import type { DocumentFetcherDeps } from './stages/download-documents';
import { createHousekeeping } from './housekeeping';
import type { Housekeeping } from './housekeeping';
import { createTextExtractor } from './stages/extract-text';

export type { ProcessorService } from './processor.service';
export type { MatchFilter, MatchTender } from './processor.types';

export type ProcessorModuleDeps = {
  queue: Queue;
  jwtSecret: string;
  registry: Registry;
  store: ObjectStore;
  /** The limiter the collector plugins use, so one portal sees one request rate. */
  siteLimiter: SiteLimiter;
  /** Not given when the AI is switched off (no API key). */
  llm?: LlmClient;
  /** Without it scanned pages have no text. */
  ocr?: OcrClient;
} & Pick<DocumentFetcherDeps, 'allowAddress'>;
export type ProcessorModule = {
  router: Router;
  service: ProcessorService;
  /** Start it after the queue. */
  housekeeping: Housekeeping;
};

/** Wires the processor module and subscribes it to tender.collected. Call before queue.start(). */
export function createProcessorModule(db: Db, deps: ProcessorModuleDeps): ProcessorModule {
  const service = new ProcessorService({
    db,
    repo: new ProcessorRepository(db),
    metrics: createProcessorMetrics(deps.registry),
    queue: deps.queue,
    extractText: createTextExtractor(deps.store, deps.ocr),
    ...(deps.llm ? { llm: deps.llm } : {}),
    fetchDocument: createDocumentFetcher({
      limiter: deps.siteLimiter,
      store: deps.store,
      ...(deps.allowAddress ? { allowAddress: deps.allowAddress } : {}),
    }),
  });
  deps.queue.subscribe('tender.collected', 'processor', (job) => service.handleCollected(job));
  return {
    router: createTenderRouter({ service, jwtSecret: deps.jwtSecret }),
    service,
    housekeeping: createHousekeeping(service),
  };
}

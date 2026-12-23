import type { Registry } from 'prom-client';

import type { Db } from '../../database/db';
import type { Queue } from '../../shared/queue/queue';
import { createProcessorMetrics } from './processor.metrics';
import { ProcessorRepository } from './processor.repository';
import { ProcessorService } from './processor.service';

export type { ProcessorService } from './processor.service';

export type ProcessorModuleDeps = { queue: Queue; registry: Registry };
export type ProcessorModule = { service: ProcessorService };

/** Wires the processor module and subscribes it to tender.collected. Call before queue.start(). */
export function createProcessorModule(db: Db, deps: ProcessorModuleDeps): ProcessorModule {
  const service = new ProcessorService({
    db,
    repo: new ProcessorRepository(),
    metrics: createProcessorMetrics(deps.registry),
  });
  deps.queue.subscribe('tender.collected', 'processor', (job) => service.handleCollected(job));
  return { service };
}

import { Counter, Histogram } from 'prom-client';
import type { Registry } from 'prom-client';

import { JOB_BUCKETS } from '../../shared/metrics/metrics';

/** The processor metrics of metrics-and-alerts.md (Module metrics) that are recorded so far. */
export type ProcessorMetrics = {
  tenders: Counter<'result'>;
  stageDuration: Histogram<'stage'>;
};

export function createProcessorMetrics(registry: Registry): ProcessorMetrics {
  return {
    tenders: new Counter({
      name: 'nivida_processor_tenders_total',
      help: 'Tenders processed; result is new, amended, duplicate or rejected',
      labelNames: ['result'],
      registers: [registry],
    }),
    stageDuration: new Histogram({
      name: 'nivida_processor_stage_duration_seconds',
      help: 'Time per stage: download, extract, ai, embed, save',
      labelNames: ['stage'],
      buckets: JOB_BUCKETS,
      registers: [registry],
    }),
  };
}

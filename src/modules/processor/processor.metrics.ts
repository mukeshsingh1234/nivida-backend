import { Counter } from 'prom-client';
import type { Registry } from 'prom-client';

/** The processor metrics of metrics-and-alerts.md (Module metrics) that are recorded so far. */
export type ProcessorMetrics = { tenders: Counter<'result'> };

export function createProcessorMetrics(registry: Registry): ProcessorMetrics {
  return {
    tenders: new Counter({
      name: 'nivida_processor_tenders_total',
      help: 'Tenders processed; result is new, amended, duplicate or rejected',
      labelNames: ['result'],
      registers: [registry],
    }),
  };
}

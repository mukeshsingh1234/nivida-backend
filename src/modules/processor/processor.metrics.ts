import { Counter, Histogram } from 'prom-client';
import type { Registry } from 'prom-client';

import { JOB_BUCKETS } from '../../shared/metrics/metrics';

/** The processor metrics of metrics-and-alerts.md (Module metrics) that are recorded so far. */
export type ProcessorMetrics = {
  tenders: Counter<'result'>;
  stageDuration: Histogram<'stage'>;
  aiTokens: Counter<'kind'>;
  aiCost: Counter;
  aiFailures: Counter<'reason'>;
};

export function createProcessorMetrics(registry: Registry): ProcessorMetrics {
  return {
    tenders: new Counter({
      name: 'nivida_processor_tenders_total',
      help: 'Tenders processed; result is new, amended, duplicate or rejected',
      labelNames: ['result'],
      registers: [registry],
    }),
    aiTokens: new Counter({
      name: 'nivida_ai_tokens_total',
      help: 'AI tokens used; kind is input or output',
      labelNames: ['kind'],
      registers: [registry],
    }),
    aiCost: new Counter({
      name: 'nivida_ai_cost_rupees_total',
      help: 'Money spent on the AI API, estimated from the tokens used',
      registers: [registry],
    }),
    aiFailures: new Counter({
      name: 'nivida_ai_extraction_failures_total',
      help: 'AI extractions that failed; reason is bad_json, timeout, refused or unavailable',
      labelNames: ['reason'],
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

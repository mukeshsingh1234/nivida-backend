import { Counter, Gauge, Histogram } from 'prom-client';
import type { Registry } from 'prom-client';

/**
 * The collector metrics of metrics-and-alerts.md (Module metrics) that the scheduler and runs
 * record. The source label is the source name: a small, admin-controlled set.
 */
export type CollectorMetrics = {
  runs: Counter<'source' | 'status'>;
  runDuration: Histogram<'source'>;
  tendersFound: Counter<'source'>;
  lastSuccess: Gauge<'source'>;
  runsSkipped: Counter<'source'>;
  sourcePaused: Gauge<'source'>;
};

export function createCollectorMetrics(registry: Registry): CollectorMetrics {
  const registers = [registry];
  return {
    runs: new Counter({
      name: 'nivida_collector_runs_total',
      help: 'Scrape runs; status is ok, failed, blocked or layout_changed',
      labelNames: ['source', 'status'],
      registers,
    }),
    runDuration: new Histogram({
      name: 'nivida_collector_run_duration_seconds',
      help: 'How long a full run of one portal takes',
      labelNames: ['source'],
      // A run can include the 2-minute retry wait, so the buckets go up to 10 minutes.
      buckets: [1, 5, 15, 30, 60, 120, 180, 300, 600],
      registers,
    }),
    tendersFound: new Counter({
      name: 'nivida_collector_tenders_found_total',
      help: 'Tender rows seen on the portal',
      labelNames: ['source'],
      registers,
    }),
    lastSuccess: new Gauge({
      name: 'nivida_collector_last_success_timestamp_seconds',
      help: 'Unix time of the last good run',
      labelNames: ['source'],
      registers,
    }),
    runsSkipped: new Counter({
      name: 'nivida_collector_runs_skipped_total',
      help: 'Scheduled runs skipped because the previous run of the source was still going',
      labelNames: ['source'],
      registers,
    }),
    sourcePaused: new Gauge({
      name: 'nivida_collector_source_paused',
      help: '1 if an admin or the circuit breaker paused the source',
      labelNames: ['source'],
      registers,
    }),
  };
}

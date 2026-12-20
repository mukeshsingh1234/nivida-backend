import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/** Buckets for HTTP histograms, from backend-lld.md Appendix B.3. */
export const HTTP_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

/** Buckets for job histograms, from backend-lld.md Appendix B.3. */
export const JOB_BUCKETS = [0.5, 1, 5, 15, 30, 60, 120];

export type BuildInfo = { version: string; commit: string };

export type Metrics = {
  registry: Registry;
  httpRequestsTotal: Counter<'route' | 'method' | 'status_class'>;
  httpRequestDuration: Histogram<'route' | 'method'>;
  httpRequestsInFlight: Gauge;
  queueJobsProcessed: Counter<'topic' | 'outcome'>;
  queueJobDuration: Histogram<'topic'>;
  queueJobsPending: Gauge<'topic'>;
  queueOldestPendingAge: Gauge<'topic'>;
};

/**
 * The generic metrics of Appendix B.4 that exist so far. Each call makes its own registry, so
 * tests can build many apps. Names and labels must match Appendix B exactly.
 */
export function createMetrics(build: BuildInfo): Metrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  const buildInfo = new Gauge({
    name: 'nivida_build_info',
    help: 'Always 1; tells which build is running',
    labelNames: ['version', 'commit'],
    registers: [registry],
  });
  buildInfo.set({ version: build.version, commit: build.commit }, 1);

  return {
    registry,
    httpRequestsTotal: new Counter({
      name: 'nivida_http_requests_total',
      help: 'HTTP requests per route; status_class is 2xx, 4xx or 5xx',
      labelNames: ['route', 'method', 'status_class'],
      registers: [registry],
    }),
    httpRequestDuration: new Histogram({
      name: 'nivida_http_request_duration_seconds',
      help: 'How long HTTP requests take',
      labelNames: ['route', 'method'],
      buckets: HTTP_BUCKETS,
      registers: [registry],
    }),
    httpRequestsInFlight: new Gauge({
      name: 'nivida_http_requests_in_flight',
      help: 'HTTP requests being handled right now',
      registers: [registry],
    }),
    queueJobsProcessed: new Counter({
      name: 'nivida_queue_jobs_processed_total',
      help: 'Queue jobs done; outcome is success, retry or dead',
      labelNames: ['topic', 'outcome'],
      registers: [registry],
    }),
    queueJobDuration: new Histogram({
      name: 'nivida_queue_job_duration_seconds',
      help: 'How long one queue job takes',
      labelNames: ['topic'],
      buckets: JOB_BUCKETS,
      registers: [registry],
    }),
    queueJobsPending: new Gauge({
      name: 'nivida_queue_jobs_pending',
      help: 'Jobs waiting in the DbQueue',
      labelNames: ['topic'],
      registers: [registry],
    }),
    queueOldestPendingAge: new Gauge({
      name: 'nivida_queue_oldest_pending_age_seconds',
      help: 'Age of the oldest waiting job',
      labelNames: ['topic'],
      registers: [registry],
    }),
  };
}

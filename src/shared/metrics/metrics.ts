import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * Buckets for HTTP histograms, from metrics-and-alerts.md (naming and label rules). The database
 * and external-call histograms use the same buckets, since the doc gives no others for them.
 */
export const HTTP_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

/** Buckets for job histograms, from metrics-and-alerts.md (naming and label rules). */
export const JOB_BUCKETS = [0.5, 1, 5, 15, 30, 60, 120];

export type BuildInfo = { version: string; commit: string };

/** The counts nivida_db_pool_connections reads; pg's Pool has these fields. */
export type DbPoolStats = { totalCount: number; idleCount: number; waitingCount: number };

export type Metrics = {
  registry: Registry;
  httpRequestsTotal: Counter<'route' | 'method' | 'status_class'>;
  httpRequestDuration: Histogram<'route' | 'method'>;
  httpRequestsInFlight: Gauge;
  queueJobsProcessed: Counter<'topic' | 'outcome'>;
  queueJobDuration: Histogram<'topic'>;
  queueJobsPending: Gauge<'topic'>;
  queueOldestPendingAge: Gauge<'topic'>;
  dbPoolConnections: Gauge<'state'>;
  /** operation is the repository method name. */
  dbQueryDuration: Histogram<'operation'>;
  /** target is a fixed service name (portal source, ai, whatsapp, email), never a URL. */
  externalRequestsTotal: Counter<'target' | 'outcome'>;
  externalRequestDuration: Histogram<'target'>;
};

/**
 * The generic metrics of metrics-and-alerts.md.
 * Each call makes its own registry, so tests can build many apps. Names and labels must match
 * metrics-and-alerts.md exactly. When dbPool is given, the pool gauge reads it on every scrape.
 */
export function createMetrics(build: BuildInfo, dbPool?: DbPoolStats): Metrics {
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
    dbPoolConnections: new Gauge({
      name: 'nivida_db_pool_connections',
      help: 'Postgres pool connections: idle, used, waiting',
      labelNames: ['state'],
      registers: [registry],
      collect() {
        if (!dbPool) return;
        this.set({ state: 'idle' }, dbPool.idleCount);
        this.set({ state: 'used' }, dbPool.totalCount - dbPool.idleCount);
        this.set({ state: 'waiting' }, dbPool.waitingCount);
      },
    }),
    dbQueryDuration: new Histogram({
      name: 'nivida_db_query_duration_seconds',
      help: 'Query time; operation is the repository method name',
      labelNames: ['operation'],
      buckets: HTTP_BUCKETS,
      registers: [registry],
    }),
    externalRequestsTotal: new Counter({
      name: 'nivida_external_requests_total',
      help: 'Calls to portals, AI API, WhatsApp and email',
      labelNames: ['target', 'outcome'],
      registers: [registry],
    }),
    externalRequestDuration: new Histogram({
      name: 'nivida_external_request_duration_seconds',
      help: 'How long calls to external services take',
      labelNames: ['target'],
      buckets: HTTP_BUCKETS,
      registers: [registry],
    }),
  };
}

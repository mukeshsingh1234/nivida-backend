import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/** Buckets for HTTP histograms, from backend-lld.md Appendix B.3. */
export const HTTP_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

export type BuildInfo = { version: string; commit: string };

export type Metrics = {
  registry: Registry;
  httpRequestsTotal: Counter<'route' | 'method' | 'status_class'>;
  httpRequestDuration: Histogram<'route' | 'method'>;
  httpRequestsInFlight: Gauge;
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
  };
}

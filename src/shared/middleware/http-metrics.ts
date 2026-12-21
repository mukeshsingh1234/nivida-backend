import type { Request, RequestHandler } from 'express';

import type { Metrics } from '../metrics/metrics';

/** Label for requests that matched no route, so raw URLs never become label values. */
export const UNMATCHED_ROUTE = 'unmatched';

/**
 * Remembers the full route pattern (/api/v1/tenders/:id) at the moment Express matches a route.
 * Reading req.route and req.baseUrl when the response ends is not enough: if the handler fails,
 * Express has already reset baseUrl to the parent router by then.
 */
function trackRoutePattern(req: Request): () => string {
  let pattern: string | undefined;
  let route: unknown;
  Object.defineProperty(req, 'route', {
    configurable: true,
    enumerable: true,
    get: () => route,
    set: (value: unknown) => {
      route = value;
      const path = (value as { path?: unknown } | undefined)?.path;
      if (typeof path === 'string') pattern = `${req.baseUrl}${path}` || '/';
    },
  });
  return () => pattern ?? UNMATCHED_ROUTE;
}

/** Records nivida_http_requests_total, _duration_seconds and _in_flight for every request. */
export function httpMetrics(metrics: Metrics): RequestHandler {
  return (req, res, next) => {
    metrics.httpRequestsInFlight.inc();
    const stopTimer = metrics.httpRequestDuration.startTimer();
    const routeLabel = trackRoutePattern(req);
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      const route = routeLabel();
      const method = req.method;
      metrics.httpRequestsInFlight.dec();
      stopTimer({ route, method });
      metrics.httpRequestsTotal.inc({
        route,
        method,
        status_class: `${Math.floor(res.statusCode / 100)}xx`,
      });
    };
    res.on('finish', finish);
    res.on('close', finish);
    next();
  };
}

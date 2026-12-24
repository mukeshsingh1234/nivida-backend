import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { Router } from 'express';
import type { Express } from 'express';

import type { Env } from './config/env';
import { errorHandler, notFound } from './shared/middleware/error';
import { httpMetrics } from './shared/middleware/http-metrics';
import { requestId, requestLogContext } from './shared/middleware/request-id';
import type { Metrics } from './shared/metrics/metrics';

export const API_PREFIX = '/api/v1';

export type AppDeps = {
  env: Pick<Env, 'FRONTEND_ORIGIN' | 'JSON_BODY_LIMIT' | 'APP_VERSION'>;
  metrics: Metrics;
  /** Health check of the database; true when it answers. */
  checkDb: () => Promise<boolean>;
  /** Module routers mounted under /api/v1. Empty until the modules are built. */
  apiRouters?: Router[];
  /** The OpenAPI document, served at /api/v1/docs/openapi.json. */
  apiDocument?: object;
};

/** The public API app (port PORT). It does not listen; server.ts does. */
export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestId());
  app.use(httpMetrics(deps.metrics));
  app.use(cors({ origin: deps.env.FRONTEND_ORIGIN, credentials: true }));
  app.use(cookieParser());
  app.use(express.json({ limit: deps.env.JSON_BODY_LIMIT }));
  app.use(requestLogContext());

  // api-contracts.md (Health and metrics): 200 when the database answers, 503 when it does not.
  app.get('/health', async (_req, res) => {
    if (await deps.checkDb()) {
      res.status(200).json({ status: 'ok', db: 'ok', version: deps.env.APP_VERSION });
    } else {
      res.status(503).json({ status: 'down', db: 'error' });
    }
  });

  const api = Router();
  const { apiDocument } = deps;
  if (apiDocument) api.get('/docs/openapi.json', (_req, res) => res.json(apiDocument));
  for (const router of deps.apiRouters ?? []) api.use(router);
  app.use(API_PREFIX, api);

  app.use(notFound());
  app.use(errorHandler());
  return app;
}

/** The internal metrics app (port METRICS_PORT): only GET /metrics in Prometheus text format. */
export function createMetricsApp(metrics: Metrics): Express {
  const app = express();
  app.disable('x-powered-by');
  app.get('/metrics', async (_req, res) => {
    res.setHeader('Content-Type', metrics.registry.contentType);
    res.send(await metrics.registry.metrics());
  });
  return app;
}

import { Router } from 'express';
import request from 'supertest';

import { createApp, createMetricsApp } from '../../src/app';
import { createMetrics } from '../../src/shared/metrics/metrics';
import { AppError } from '../../src/shared/utils/errors';
import { silenceLogger } from '../helpers/silence-logger';

silenceLogger();

const env = {
  FRONTEND_ORIGIN: 'http://localhost:3000',
  JSON_BODY_LIMIT: '100kb',
  APP_VERSION: '1.4.0',
};

function build(checkDb: () => Promise<boolean> = () => Promise.resolve(true)) {
  const metrics = createMetrics({ version: '1.4.0', commit: 'abc1234' });
  const demo = Router();
  demo.get('/tenders/:id', (req, res) => {
    res.json({ id: req.params.id });
  });
  demo.get('/fails/:id', (_req, _res, next) => next(new AppError('TENDER_NOT_FOUND')));
  const app = createApp({ env, metrics, checkDb, apiRouters: [demo] });
  return { app, metricsApp: createMetricsApp(metrics) };
}

describe('GET /health', () => {
  it('answers 200 with the version when the database answers', async () => {
    const res = await request(build().app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', db: 'ok', version: '1.4.0' });
  });

  it('answers 503 when the database check fails', async () => {
    const res = await request(build(() => Promise.resolve(false)).app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'down', db: 'error' });
  });
});

describe('createApp', () => {
  it('mounts module routers under /api/v1', async () => {
    const res = await request(build().app).get('/api/v1/tenders/42');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: '42' });
  });

  it('answers unknown routes with 404 NOT_FOUND', async () => {
    const res = await request(build().app).get('/api/v1/nothing-here');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('allows CORS with credentials only for the frontend origin', async () => {
    const { app } = build();
    const allowed = await request(app).get('/health').set('Origin', 'http://localhost:3000');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    const other = await request(app).get('/health').set('Origin', 'https://evil.example');
    expect(other.headers['access-control-allow-origin']).not.toBe('https://evil.example');
  });

  it('sets X-Request-Id and hides X-Powered-By', async () => {
    const res = await request(build().app).get('/health');
    expect(res.headers['x-request-id']).toMatch(/^req_/);
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('GET /metrics (internal app)', () => {
  it('serves default metrics and nivida_build_info', async () => {
    const res = await request(build().metricsApp).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    expect(res.text).toContain('process_cpu_seconds_total');
    expect(res.text).toContain('nodejs_eventloop_lag_seconds');
    expect(res.text).toContain('nivida_build_info{version="1.4.0",commit="abc1234"} 1');
  });

  it('labels HTTP metrics with the route pattern, never the real path', async () => {
    const { app, metricsApp } = build();
    await request(app).get('/api/v1/tenders/42');
    await request(app).get('/api/v1/fails/9');
    await request(app).get('/random/path/123');
    await request(app).get('/health');
    const text = (await request(metricsApp).get('/metrics')).text;
    expect(text).toContain(
      'nivida_http_requests_total{route="/api/v1/tenders/:id",method="GET",status_class="2xx"} 1',
    );
    expect(text).toContain(
      'nivida_http_requests_total{route="/api/v1/fails/:id",method="GET",status_class="4xx"} 1',
    );
    expect(text).toContain(
      'nivida_http_requests_total{route="/health",method="GET",status_class="2xx"} 1',
    );
    expect(text).toContain(
      'nivida_http_requests_total{route="unmatched",method="GET",status_class="4xx"} 1',
    );
    expect(text).toContain('nivida_http_request_duration_seconds_bucket{le="0.05"');
    expect(text).toContain('nivida_http_requests_in_flight 0');
    expect(text).not.toMatch(/tenders\/42|random\/path/);
  });

  it('is not served on the public API app', async () => {
    const res = await request(build().app).get('/metrics');
    expect(res.status).toBe(404);
  });
});

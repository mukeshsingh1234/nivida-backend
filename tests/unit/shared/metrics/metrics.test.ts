import { HTTP_BUCKETS, createMetrics } from '../../../../src/shared/metrics/metrics';

const build = { version: '1.4.0', commit: 'abc1234' };

describe('createMetrics', () => {
  it('uses the HTTP buckets from metrics-and-alerts.md', () => {
    expect(HTTP_BUCKETS).toEqual([0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]);
  });

  it('reads the pool counts on every scrape as idle, used and waiting', async () => {
    const pool = { totalCount: 5, idleCount: 2, waitingCount: 1 };
    const metrics = createMetrics(build, pool);

    let text = await metrics.registry.metrics();
    expect(text).toContain('nivida_db_pool_connections{state="idle"} 2');
    expect(text).toContain('nivida_db_pool_connections{state="used"} 3');
    expect(text).toContain('nivida_db_pool_connections{state="waiting"} 1');

    pool.totalCount = 4;
    pool.idleCount = 4;
    pool.waitingCount = 0;
    text = await metrics.registry.metrics();
    expect(text).toContain('nivida_db_pool_connections{state="idle"} 4');
    expect(text).toContain('nivida_db_pool_connections{state="used"} 0');
    expect(text).toContain('nivida_db_pool_connections{state="waiting"} 0');
  });

  it('exposes no pool values when no pool is given', async () => {
    const text = await createMetrics(build).registry.metrics();
    expect(text).not.toMatch(/nivida_db_pool_connections\{/);
  });

  it('defines the database and external-call metrics with their exact labels', async () => {
    const metrics = createMetrics(build);
    metrics.dbQueryDuration.observe({ operation: 'findUserByEmail' }, 0.02);
    metrics.externalRequestsTotal.inc({ target: 'email', outcome: 'success' });
    metrics.externalRequestDuration.observe({ target: 'email' }, 0.3);

    const text = await metrics.registry.metrics();
    expect(text).toContain(
      'nivida_db_query_duration_seconds_bucket{le="0.05",operation="findUserByEmail"} 1',
    );
    expect(text).toContain('nivida_external_requests_total{target="email",outcome="success"} 1');
    expect(text).toContain(
      'nivida_external_request_duration_seconds_bucket{le="0.5",target="email"} 1',
    );
  });
});

import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/metrics/prometheus/route';
import { createAuthenticatedRequest } from '@/lib/test-utils';
import { metricsRegistry } from '@/lib/metrics';
import { Counter } from 'prom-client';

describe('GET /api/metrics/prometheus (#141)', () => {
  beforeEach(() => {
    // Reset the test-only counter so observations don't leak between cases.
    metricsRegistry.removeSingleMetric('skynet_prometheus_test_total');
  });

  it('returns Prometheus text format with a 200', async () => {
    const req = createAuthenticatedRequest('GET', 'http://localhost/api/metrics/prometheus');
    const res = await GET(req);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');

    const text = await res.text();
    expect(text).toContain('# TYPE skynet_http_request_duration_ms histogram');
    expect(text).toContain('process="web"');
  });

  it('requires Bearer API key authentication', async () => {
    const req = new Request('http://localhost/api/metrics/prometheus');
    const res = await GET(req as unknown as import('next/server').NextRequest);

    expect(res.status).toBe(401);
  });

  it('reflects metrics recorded since process start', async () => {
    const counter = new Counter({
      name: 'skynet_prometheus_test_total',
      help: 'Test counter for prometheus route',
      registers: [metricsRegistry],
    });
    counter.inc();

    const req = createAuthenticatedRequest('GET', 'http://localhost/api/metrics/prometheus');
    const res = await GET(req);
    const text = await res.text();

    expect(text).toContain('skynet_prometheus_test_total{process="web"} 1');
  });
});

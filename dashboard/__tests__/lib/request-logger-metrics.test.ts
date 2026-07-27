import { describe, it, expect, beforeEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { logApiRequest } from '@/lib/request-logger';
import { metricsRegistry } from '@/lib/metrics';

describe('logApiRequest — prom-client metrics (#141)', () => {
  beforeEach(() => {
    // Tests run in the same Node process, so observations persist across cases.
    // We verify the labels introduced by this test rather than resetting global
    // metrics, which avoids invalidating the singleton Counter/Histogram instances
    // created at module load time in lib/metrics.ts.
  });

  it('records an HTTP duration observation for an API request', async () => {
    const req = new NextRequest(new URL('http://localhost/api/v1/health'));
    const res = NextResponse.json({ ok: true }, { status: 200 });

    await logApiRequest(req, res, Date.now() - 50, 'req-123');

    const text = await metricsRegistry.metrics();
    expect(text).toContain('skynet_http_request_duration_ms_bucket');
    expect(text).toContain('route="/api/v1/health"');
    expect(text).toContain('method="GET"');
    expect(text).toContain('status="200"');
  });

  it('increments the request counter', async () => {
    const req = new NextRequest(new URL('http://localhost/api/v1/nodes'));
    const res = NextResponse.json({ ok: true }, { status: 200 });

    await logApiRequest(req, res, Date.now() - 10, 'req-456');

    const text = await metricsRegistry.metrics();
    expect(text).toContain('skynet_http_requests_total{');
    expect(text).toContain('route="/api/v1/nodes"');
    expect(text).toContain('method="GET"');
    expect(text).toContain('status="200"');
  });

  it('skips non-API routes', async () => {
    const req = new NextRequest(new URL('http://localhost/fleet'));
    const res = NextResponse.json({ ok: true }, { status: 200 });

    await logApiRequest(req, res, Date.now() - 10, 'req-789');

    const text = await metricsRegistry.metrics();
    expect(text).not.toContain('route="/fleet"');
  });
});

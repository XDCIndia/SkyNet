/**
 * #786 — lib/metrics must survive being evaluated more than once per process.
 *
 * The registry lives on globalThis so it outlives module re-evaluation, but the
 * metrics used to be constructed unconditionally at module scope. A second
 * evaluation therefore re-registered names the surviving registry already held
 * and prom-client threw:
 *
 *   Error: A metric with the name skynet_http_request_duration_ms has already
 *          been registered.
 *
 * Because that throw happens during module init, it took down every route that
 * transitively imports this file — which is exactly what happened in production
 * when #412's scheduler pulled lib/metrics into the instrumentation hook's
 * webpack runtime.
 *
 * `vi.resetModules()` reproduces the failure mode faithfully: it clears the
 * module cache so the next import re-evaluates the file, while globalThis (and
 * therefore the registry) persists — the same asymmetry a second webpack
 * runtime creates.
 */

import { describe, it, expect, vi } from 'vitest';

describe('#786 lib/metrics re-evaluation safety', () => {
  it('can be imported twice in one process without throwing', async () => {
    const first = await import('@/lib/metrics');
    expect(first.metricsRegistry).toBeDefined();

    vi.resetModules();

    // Before the fix this rejected with "has already been registered".
    await expect(import('@/lib/metrics')).resolves.toBeDefined();
  });

  it('reuses the same registry across evaluations', async () => {
    const a = await import('@/lib/metrics');
    const registryA = a.metricsRegistry;

    vi.resetModules();
    const b = await import('@/lib/metrics');

    // The globalThis singleton must hand back the identical registry, otherwise
    // metrics recorded by one runtime would be invisible to the /metrics route
    // served by another.
    expect(b.metricsRegistry).toBe(registryA);
  });

  it('returns the already-registered metric instance rather than a duplicate', async () => {
    const a = await import('@/lib/metrics');
    const durationA = a.httpRequestDuration;

    vi.resetModules();
    const b = await import('@/lib/metrics');

    expect(b.httpRequestDuration).toBe(durationA);
  });

  it('does not register duplicate series names in the registry', async () => {
    const a = await import('@/lib/metrics');
    const before = (await a.metricsRegistry.getMetricsAsJSON()).map((m) => m.name);

    vi.resetModules();
    const b = await import('@/lib/metrics');
    const after = (await b.metricsRegistry.getMetricsAsJSON()).map((m) => m.name);

    expect(after.length).toBe(before.length);
    expect(new Set(after).size).toBe(after.length);
  });

  it('still records observations after re-evaluation', async () => {
    vi.resetModules();
    const m = await import('@/lib/metrics');

    m.recordRequest('/api/test-786', 'GET', 200, 42);

    const text = await m.metricsRegistry.metrics();
    expect(text).toContain('skynet_http_requests_total');
    expect(text).toContain('/api/test-786');
  });

  it('keeps every metric export defined after re-evaluation', async () => {
    vi.resetModules();
    const m = await import('@/lib/metrics');

    // A silent undefined here would mean the reuse path returned nothing and
    // call sites would crash on .labels()/.inc() at runtime instead of at init.
    for (const [name, value] of Object.entries(m)) {
      if (typeof value === 'function') continue; // helper fns
      expect(value, `${name} must be defined`).toBeDefined();
    }
  });
});

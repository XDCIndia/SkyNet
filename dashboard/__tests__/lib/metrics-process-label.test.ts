import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Tests for #167: every Prometheus series carries a default `process` label
// so the web, worker, ws and ethstats processes can be told apart when they
// register the same metrics.

const ORIGINAL = process.env.METRICS_PROCESS_LABEL;

function freshRegistry() {
  // lib/metrics keeps the registry in a globalThis singleton — clear it and
  // the module cache so createRegistry() re-reads METRICS_PROCESS_LABEL.
  delete (globalThis as any).__skynetMetricsRegistry;
  vi.resetModules();
}

beforeEach(freshRegistry);

afterEach(() => {
  if (ORIGINAL === undefined) {
    delete process.env.METRICS_PROCESS_LABEL;
  } else {
    process.env.METRICS_PROCESS_LABEL = ORIGINAL;
  }
  freshRegistry();
});

describe('metrics registry — process label (#167)', () => {
  it("defaults the process label to 'web'", async () => {
    delete process.env.METRICS_PROCESS_LABEL;
    const { metricsRegistry } = await import('@/lib/metrics');
    const text = await metricsRegistry.metrics();
    expect(text).toContain('process="web"');
  });

  it('honours METRICS_PROCESS_LABEL for standalone processes', async () => {
    process.env.METRICS_PROCESS_LABEL = 'worker';
    const { metricsRegistry } = await import('@/lib/metrics');
    const text = await metricsRegistry.metrics();
    expect(text).toContain('process="worker"');
    expect(text).not.toContain('process="web"');
  });
});

import { describe, it, expect } from 'vitest';
import {
  isDeniedHost, parseClientMix, pickClient, percentile, buildPayload, makeNodes, run,
} from '../../scripts/ingest-load-gen.mjs';

describe('ingest-load-gen (#1135)', () => {
  it('denies production hosts and LOADGEN_DENY_HOSTS entries', () => {
    expect(isDeniedHost('https://stats.xdcindia.com/x')).toBe(true);
    expect(isDeniedHost('https://skynet.xdcindia.com')).toBe(true);
    expect(isDeniedHost('https://staging.example.com', ['staging.example.com'])).toBe(true);
    expect(isDeniedHost('http://localhost:3005')).toBe(false);
  });

  it('picks clients by weight and computes percentiles', () => {
    const mix = parseClientMix('geth=1,erigon=3');
    expect(pickClient(mix, 0.1)).toBe('geth');
    expect(pickClient(mix, 0.9)).toBe('erigon');
    expect(() => parseClientMix('geth=0')).toThrow();
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([], 50)).toBeNull();
  });

  it('bad payloads carry an invalid nodeId', () => {
    const [n] = makeNodes(1, parseClientMix('geth=1'));
    expect(buildPayload(n!, false).nodeId).toBe(n!.id);
    expect(buildPayload(n!, true).nodeId).toBe('not-a-uuid');
  });

  it('sends the requested bad ratio and reports counts and percentiles', async () => {
    const seen: string[] = [];
    const fake = (async (_u: unknown, init?: RequestInit) => {
      const id = JSON.parse(String(init?.body)).nodeId;
      seen.push(id);
      return { ok: id !== 'not-a-uuid' } as Response;
    }) as typeof fetch;
    const report = await run(
      { target: 'http://x', path: '/hb', nodes: 5, intervalMs: 5, duration: 0.3, badRatio: 1, mix: parseClientMix('geth=1') },
      fake,
    );
    expect(report.sent).toBeGreaterThan(5);
    expect(report.bad_sent).toBe(report.sent);
    expect(report.rejected).toBe(report.sent);
    expect(report.accepted).toBe(0);
    expect(report.latency_ms.p99).not.toBeNull();
  });
});

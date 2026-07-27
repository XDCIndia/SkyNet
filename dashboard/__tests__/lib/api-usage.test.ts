/**
 * Unit tests for lib/api-usage.ts — API per-key usage metering (#670).
 */

import { describe, it, expect } from 'vitest';
import {
  aggregateEndpointUsage,
  aggregateKeyUsage,
  evaluateQuota,
  getQuotaConfig,
  normalizeUsageEvent,
  KEY_LABEL_RE,
  MAX_INGEST_BATCH,
  QUOTA_ALERT_FINGERPRINT,
  type UsageEventRow,
} from '@/lib/api-usage';

function row(overrides: Partial<UsageEventRow> = {}): UsageEventRow {
  return {
    key_label: 'integrator-a',
    endpoint: '/api/v1/nodes',
    method: 'GET',
    status_code: 200,
    ok: true,
    latency_ms: 100,
    ts: '2026-07-27T00:00:00.000Z',
    ...overrides,
  };
}

describe('normalizeUsageEvent', () => {
  it('accepts a fully-populated event', () => {
    const e = normalizeUsageEvent({
      keyLabel: 'integrator-a',
      endpoint: '/api/v1/nodes',
      method: 'get',
      statusCode: 200,
      latencyMs: 42.6,
      ts: '2026-07-26T12:00:00Z',
    });
    expect(e).not.toBeNull();
    expect(e!.method).toBe('GET');
    expect(e!.latencyMs).toBe(43);
    expect(e!.ok).toBe(true);
    expect(e!.ts).toBe('2026-07-26T12:00:00.000Z');
  });

  it('derives ok from the status code when omitted', () => {
    expect(normalizeUsageEvent({ keyLabel: 'k', endpoint: '/a', method: 'GET', statusCode: 200 })!.ok).toBe(true);
    expect(normalizeUsageEvent({ keyLabel: 'k', endpoint: '/a', method: 'GET', statusCode: 500 })!.ok).toBe(false);
  });

  it('defaults ts to now when omitted and allows null latency', () => {
    const e = normalizeUsageEvent({ keyLabel: 'k', endpoint: '/a', method: 'GET', statusCode: 200 });
    expect(e).not.toBeNull();
    expect(Number.isNaN(new Date(e!.ts).getTime())).toBe(false);
    expect(e!.latencyMs).toBeNull();
  });

  it('rejects malformed events individually', () => {
    const base = { keyLabel: 'k', endpoint: '/a', method: 'GET', statusCode: 200 };
    expect(normalizeUsageEvent(null)).toBeNull();
    expect(normalizeUsageEvent({ ...base, keyLabel: 'bad key!' })).toBeNull();
    expect(normalizeUsageEvent({ ...base, keyLabel: '' })).toBeNull();
    expect(normalizeUsageEvent({ ...base, endpoint: 'no-leading-slash' })).toBeNull();
    expect(normalizeUsageEvent({ ...base, endpoint: '' })).toBeNull();
    expect(normalizeUsageEvent({ ...base, method: 'TELEPORT' })).toBeNull();
    expect(normalizeUsageEvent({ ...base, statusCode: 99 })).toBeNull();
    expect(normalizeUsageEvent({ ...base, statusCode: 600 })).toBeNull();
    expect(normalizeUsageEvent({ ...base, statusCode: 'abc' })).toBeNull();
    expect(normalizeUsageEvent({ ...base, latencyMs: -1 })).toBeNull();
    expect(normalizeUsageEvent({ ...base, latencyMs: Number.NaN })).toBeNull();
    expect(normalizeUsageEvent({ ...base, ts: 'not-a-date' })).toBeNull();
  });

  it('key labels never contain raw secrets (charset restricted)', () => {
    expect(KEY_LABEL_RE.test('integrator-a_1.0:eu@prod')).toBe(true);
    expect(KEY_LABEL_RE.test('key with spaces')).toBe(false);
    expect(KEY_LABEL_RE.test('key+with/plus')).toBe(false);
  });
});

describe('aggregateKeyUsage', () => {
  it('rolls rows up per key with counts, error rate, latency and share', () => {
    const rows = [
      row({ key_label: 'a', latency_ms: 100, ts: '2026-07-27T00:00:03Z' }),
      row({ key_label: 'a', latency_ms: 200, ts: '2026-07-27T00:00:02Z' }),
      row({ key_label: 'a', latency_ms: 300, ok: false, status_code: 500, ts: '2026-07-27T00:00:01Z' }),
      row({ key_label: 'b', latency_ms: 50 }),
    ];
    const [a, b] = aggregateKeyUsage(rows);
    expect(a!.keyLabel).toBe('a');
    expect(a!.requests).toBe(3);
    expect(a!.errors).toBe(1);
    expect(a!.errorRate).toBeCloseTo(1 / 3);
    expect(a!.share).toBeCloseTo(3 / 4);
    expect(a!.avgLatencyMs).toBe(200);
    expect(a!.p50LatencyMs).toBe(200);
    expect(a!.lastSeenAt).toBe('2026-07-27T00:00:03Z');
    expect(b!.keyLabel).toBe('b');
    expect(b!.requests).toBe(1);
    expect(b!.errorRate).toBe(0);
  });

  it('returns top endpoints per key, most-used first, capped at 5', () => {
    const rows = [
      row({ endpoint: '/api/v1/nodes' }),
      row({ endpoint: '/api/v1/nodes' }),
      row({ endpoint: '/api/v1/peers' }),
    ];
    const [a] = aggregateKeyUsage(rows);
    expect(a!.topEndpoints).toEqual([
      { endpoint: '/api/v1/nodes', requests: 2 },
      { endpoint: '/api/v1/peers', requests: 1 },
    ]);
  });

  it('handles rows without latency', () => {
    const [a] = aggregateKeyUsage([row({ latency_ms: null })]);
    expect(a!.avgLatencyMs).toBeNull();
    expect(a!.p50LatencyMs).toBeNull();
    expect(a!.p95LatencyMs).toBeNull();
  });

  it('returns an empty array for no rows', () => {
    expect(aggregateKeyUsage([])).toEqual([]);
  });
});

describe('aggregateEndpointUsage', () => {
  it('rolls rows up per endpoint across keys', () => {
    const rows = [
      row({ key_label: 'a', endpoint: '/api/v1/nodes', latency_ms: 100 }),
      row({ key_label: 'b', endpoint: '/api/v1/nodes', latency_ms: 300, ok: false }),
      row({ key_label: 'a', endpoint: '/api/v1/peers', latency_ms: 10 }),
    ];
    const [nodes, peers] = aggregateEndpointUsage(rows);
    expect(nodes!.endpoint).toBe('/api/v1/nodes');
    expect(nodes!.requests).toBe(2);
    expect(nodes!.errorRate).toBeCloseTo(0.5);
    expect(nodes!.p50LatencyMs).toBe(100); // nearest-rank p50 on [100, 300]
    expect(peers!.endpoint).toBe('/api/v1/peers');
    expect(peers!.requests).toBe(1);
  });
});

describe('getQuotaConfig', () => {
  it('uses defaults when env is unset', () => {
    expect(getQuotaConfig({} as NodeJS.ProcessEnv)).toEqual({
      monthlyQuota: 1_000_000,
      warningRatio: 0.8,
      criticalRatio: 1.0,
    });
  });

  it('parses overrides and ignores malformed values', () => {
    expect(
      getQuotaConfig({
        API_USAGE_MONTHLY_QUOTA: '5000',
        API_USAGE_QUOTA_WARNING_RATIO: '0.5',
        API_USAGE_QUOTA_CRITICAL_RATIO: '0.9',
      } as unknown as NodeJS.ProcessEnv)
    ).toEqual({ monthlyQuota: 5000, warningRatio: 0.5, criticalRatio: 0.9 });

    expect(
      getQuotaConfig({
        API_USAGE_MONTHLY_QUOTA: '-5',
        API_USAGE_QUOTA_WARNING_RATIO: 'abc',
      } as unknown as NodeJS.ProcessEnv)
    ).toEqual({ monthlyQuota: 1_000_000, warningRatio: 0.8, criticalRatio: 1.0 });
  });
});

describe('evaluateQuota', () => {
  const config = { monthlyQuota: 1000, warningRatio: 0.8, criticalRatio: 1.0 };

  it('is ok when every key is under the warning ratio', () => {
    const status = evaluateQuota(new Map([['a', 100]]), config);
    expect(status.severity).toBe('ok');
    expect(status.keys).toEqual([]);
  });

  it('flags warning at/above the warning ratio and critical at/above the critical ratio', () => {
    const status = evaluateQuota(
      new Map([
        ['warm', 800],
        ['hot', 1500],
        ['fine', 10],
      ]),
      config
    );
    expect(status.severity).toBe('critical');
    expect(status.keys.map((k) => [k.keyLabel, k.severity])).toEqual([
      ['hot', 'critical'],
      ['warm', 'warning'],
    ]);
    expect(status.keys[0]!.ratio).toBeCloseTo(1.5);
  });

  it('sorts flagged keys worst-first', () => {
    const status = evaluateQuota(
      new Map([
        ['x', 900],
        ['y', 2000],
      ]),
      config
    );
    expect(status.keys.map((k) => k.keyLabel)).toEqual(['y', 'x']);
  });

  it('exposes a stable alert fingerprint', () => {
    expect(QUOTA_ALERT_FINGERPRINT).toBe('api-usage-quota');
  });
});

describe('ingest contract', () => {
  it('caps batches at MAX_INGEST_BATCH', () => {
    expect(MAX_INGEST_BATCH).toBe(500);
  });
});

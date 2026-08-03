/**
 * Tests for issue #681 — metric retention lifecycle (lib/metric-retention.ts):
 * tier config from env, hot/warm/cold range splitting, cold-tier object keys,
 * NDJSON round-trip, series merging, and the rollup / cold-export / read-path
 * orchestration against a fake query function (no DB, no S3).
 */

import { describe, it, expect } from 'vitest';
import {
  retentionConfigFromEnv,
  retentionBoundaries,
  splitRangeByTier,
  buildColdObjectKey,
  serializeRollupsToNdjson,
  parseRollupsNdjson,
  mergeMetricSeries,
  rollupRowToHistoryPoint,
  runRollupPass,
  runColdExportPass,
  fetchColdHistory,
  runMetricRetentionLifecycle,
  getMetricRetentionStatus,
  coldTierUnconfiguredReason,
  sha256Hex,
  HOUR_MS,
  DAY_MS,
  type MetricRetentionConfig,
  type MetricHistoryPoint,
} from '@/lib/metric-retention';

const NOW = Date.UTC(2026, 6, 27, 12, 0, 0); // 2026-07-27T12:00:00Z

function makeCfg(overrides: Partial<MetricRetentionConfig> = {}): MetricRetentionConfig {
  return {
    rollupAfterHours: 24,
    rawHotRetentionDays: 90,
    rollupHotRetentionDays: 90,
    coldTier: {
      enabled: true,
      bucket: 'skynet-cold',
      region: 'us-east-1',
      prefix: 'metrics-cold/',
      accessKeyId: 'AKID',
      secretAccessKey: 'SECRET',
    },
    deleteAfterExport: true,
    maxExportDaysPerRun: 7,
    ...overrides,
  };
}

function point(timestamp: string, peerCount = 10): MetricHistoryPoint {
  return {
    timestamp,
    block_height: 100,
    peer_count: peerCount,
    cpu_percent: 1,
    memory_percent: 2,
    disk_percent: 3,
    sync_percent: 100,
    rpc_latency_ms: 5,
    chain_data_size: 0,
    database_size: 0,
    disk_read_bps: 0,
    disk_write_bps: 0,
    disk_iops: 0,
    net_rx_bps: 0,
    net_tx_bps: 0,
  };
}

// =============================================================================
// Configuration
// =============================================================================

describe('retentionConfigFromEnv (#681)', () => {
  it('applies documented defaults with the cold tier disabled', () => {
    const cfg = retentionConfigFromEnv({});
    expect(cfg.rollupAfterHours).toBe(24);
    expect(cfg.rawHotRetentionDays).toBe(90);
    expect(cfg.rollupHotRetentionDays).toBe(90);
    expect(cfg.deleteAfterExport).toBe(true);
    expect(cfg.maxExportDaysPerRun).toBe(7);
    expect(cfg.coldTier.enabled).toBe(false);
  });

  it('enables the cold tier only when bucket and both credentials are set', () => {
    expect(
      retentionConfigFromEnv({ METRICS_COLD_TIER_BUCKET: 'b' }).coldTier.enabled
    ).toBe(false);
    const cfg = retentionConfigFromEnv({
      METRICS_COLD_TIER_BUCKET: 'b',
      METRICS_COLD_TIER_ACCESS_KEY_ID: 'a',
      METRICS_COLD_TIER_SECRET_ACCESS_KEY: 's',
    });
    expect(cfg.coldTier.enabled).toBe(true);
    expect(cfg.coldTier.region).toBe('us-east-1');
    expect(cfg.coldTier.prefix).toBe('metrics-cold/');
  });

  it('parses windows, endpoint and prefix normalization', () => {
    const cfg = retentionConfigFromEnv({
      METRICS_ROLLUP_AFTER_HOURS: '48',
      METRICS_ROLLUP_HOT_RETENTION_DAYS: '30',
      METRICS_COLD_DELETE_AFTER_EXPORT: 'false',
      METRICS_COLD_EXPORT_MAX_DAYS_PER_RUN: '3',
      METRICS_COLD_TIER_BUCKET: 'b',
      METRICS_COLD_TIER_ACCESS_KEY_ID: 'a',
      METRICS_COLD_TIER_SECRET_ACCESS_KEY: 's',
      METRICS_COLD_TIER_ENDPOINT: 'https://minio.example.com',
      METRICS_COLD_TIER_PREFIX: '/cold',
    });
    expect(cfg.rollupAfterHours).toBe(48);
    expect(cfg.rollupHotRetentionDays).toBe(30);
    expect(cfg.deleteAfterExport).toBe(false);
    expect(cfg.maxExportDaysPerRun).toBe(3);
    expect(cfg.coldTier.endpoint).toBe('https://minio.example.com');
    expect(cfg.coldTier.prefix).toBe('cold/');
  });

  it('ignores non-numeric and non-positive overrides', () => {
    const cfg = retentionConfigFromEnv({
      METRICS_ROLLUP_AFTER_HOURS: 'abc',
      METRICS_ROLLUP_HOT_RETENTION_DAYS: '-5',
    });
    expect(cfg.rollupAfterHours).toBe(24);
    expect(cfg.rollupHotRetentionDays).toBe(90);
  });
});

// =============================================================================
// Tier boundaries + range splitting
// =============================================================================

describe('splitRangeByTier (#681)', () => {
  const cfg = makeCfg();

  it('classifies a recent range as raw only', () => {
    const segments = splitRangeByTier(NOW - 6 * HOUR_MS, NOW, cfg, NOW);
    expect(segments).toEqual([{ tier: 'raw', fromMs: NOW - 6 * HOUR_MS, toMs: NOW }]);
  });

  it('splits a range spanning all three tiers oldest-first without gaps', () => {
    const fromMs = NOW - 200 * DAY_MS;
    const segments = splitRangeByTier(fromMs, NOW, cfg, NOW);
    expect(segments.map((s) => s.tier)).toEqual(['cold', 'rollup', 'raw']);
    const b = retentionBoundaries(cfg, NOW);
    expect(segments[0]).toEqual({ tier: 'cold', fromMs, toMs: b.rollupHotBoundaryMs });
    expect(segments[1]).toEqual({ tier: 'rollup', fromMs: b.rollupHotBoundaryMs, toMs: b.rollupBoundaryMs });
    expect(segments[2]).toEqual({ tier: 'raw', fromMs: b.rollupBoundaryMs, toMs: NOW });
  });

  it('classifies a mid-age range as rollup only', () => {
    const segments = splitRangeByTier(NOW - 10 * DAY_MS, NOW - 2 * DAY_MS, cfg, NOW);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.tier).toBe('rollup');
  });
});

// =============================================================================
// Cold-tier keys + NDJSON
// =============================================================================

describe('cold-tier keys and NDJSON (#681)', () => {
  it('builds deterministic day-partitioned object keys', () => {
    const day = Date.UTC(2026, 0, 5); // 2026-01-05
    expect(buildColdObjectKey('metrics-cold/', day)).toBe(
      'metrics-cold/node_metrics_hourly/2026/01/05/node_metrics_hourly_2026-01-05.ndjson'
    );
  });

  it('round-trips rollup rows through NDJSON', () => {
    const rows = [
      { node_id: 'n1', bucket: '2026-01-05T00:00:00.000Z', sample_count: 60, avg_peer_count: 25 },
      { node_id: 'n2', bucket: '2026-01-05T00:00:00.000Z', sample_count: 58, avg_peer_count: 30 },
    ];
    const parsed = parseRollupsNdjson(serializeRollupsToNdjson(rows));
    expect(parsed).toEqual(rows);
  });

  it('serializes empty input to empty string and parses blank lines away', () => {
    expect(serializeRollupsToNdjson([])).toBe('');
    expect(parseRollupsNdjson('\n  \n')).toEqual([]);
  });

  it('rejects malformed NDJSON', () => {
    expect(() => parseRollupsNdjson('{"a":1}\nnot-json\n')).toThrow();
    expect(() => parseRollupsNdjson('[1,2,3]')).toThrow('non-object');
  });
});

// =============================================================================
// Mapping + merging
// =============================================================================

describe('rollupRowToHistoryPoint / mergeMetricSeries (#681)', () => {
  it('maps a rollup row to the public point shape', () => {
    const p = rollupRowToHistoryPoint({
      bucket: '2026-01-05T13:00:00.000Z',
      avg_block_height: '9123456',
      avg_peer_count: '25.4',
      avg_cpu_percent: '12.5',
      avg_sync_percent: '100',
    });
    expect(p.timestamp).toBe('2026-01-05T13:00:00.000Z');
    expect(p.block_height).toBe(9123456);
    expect(p.peer_count).toBe(25);
    expect(p.cpu_percent).toBe(12.5);
  });

  it('merges tiers ascending with the hotter tier winning collisions', () => {
    const ts = '2026-07-27T10:00:00.000Z';
    const raw = [point(ts, 50), point('2026-07-27T11:00:00.000Z', 51)];
    const warm = [point('2026-07-27T09:00:00.000Z', 9), point(ts, 99)];
    const cold = [point('2026-07-27T08:00:00.000Z', 8), point(ts, 1)];
    const merged = mergeMetricSeries(raw, warm, cold);
    expect(merged.map((p) => p.peer_count)).toEqual([8, 9, 50, 51]);
  });
});

// =============================================================================
// Rollup pass
// =============================================================================

describe('runRollupPass (#681)', () => {
  it('invokes the rollup policy function with the configured window', async () => {
    const calls: Array<{ text: string; params?: unknown[] }> = [];
    const q = async (text: string, params?: unknown[]) => {
      calls.push({ text, params });
      return { rows: [{ buckets: 42 }] };
    };
    const result = await runRollupPass(q, makeCfg({ rollupAfterHours: 48 }));
    expect(result.bucketsUpserted).toBe(42);
    expect(calls[0]?.text).toContain('skynet.rollup_node_metrics_1h');
    expect(calls[0]?.params).toEqual([48]);
  });
});

// =============================================================================
// Cold export pass
// =============================================================================

function makeExportFake(opts: {
  days: string[]; // ISO day strings present in the warm tier
  alreadyExported?: string[];
  rowsPerDay?: Record<string, unknown>[];
}) {
  const queries: Array<{ text: string; params?: unknown[] }> = [];
  const q = async (text: string, params?: unknown[]): Promise<{ rows: any[] }> => {
    queries.push({ text, params });
    if (/SELECT DISTINCT date_trunc\('day'/.test(text)) {
      return { rows: opts.days.map((d) => ({ day: new Date(d) })) };
    }
    if (/SELECT object_key FROM skynet\.cold_tier_exports/.test(text)) {
      return { rows: (opts.alreadyExported ?? []).map((k) => ({ object_key: k })) };
    }
    if (/SELECT \* FROM skynet\.node_metrics_hourly/.test(text)) {
      return { rows: opts.rowsPerDay ?? [] };
    }
    return { rows: [] }; // manifest INSERT, warm DELETE
  };
  return { q, queries };
}

const DAY = Date.UTC(2026, 3, 10); // 2026-04-10 (older than 90d before NOW)

describe('runColdExportPass (#681)', () => {
  it('is a no-op when the cold tier is not configured, but now reports why (#886)', async () => {
    const { q, queries } = makeExportFake({ days: [] });
    // Mirrors production: no bucket, no credentials — retentionConfigFromEnv({})'s shape.
    const cfg = makeCfg({
      coldTier: {
        enabled: false,
        bucket: '',
        region: 'us-east-1',
        prefix: 'metrics-cold/',
        accessKeyId: '',
        secretAccessKey: '',
      },
    });
    const result = await runColdExportPass(q, cfg, { nowMs: NOW });
    expect(result.enabled).toBe(false);
    expect(result.exported).toEqual([]);
    expect(queries).toHaveLength(0);
    // #886: this used to be silent — no field said why 0 rows were ever exported.
    expect(result.reason).toMatch(/METRICS_COLD_TIER_BUCKET/);
    expect(result.reason).toMatch(/METRICS_COLD_TIER_ACCESS_KEY_ID/);
    expect(result.reason).toMatch(/METRICS_COLD_TIER_SECRET_ACCESS_KEY/);
  });

  it('is enabled (no reason) once bucket + both credentials are set', async () => {
    const { q } = makeExportFake({ days: [] });
    const cfg = makeCfg();
    const result = await runColdExportPass(q, cfg, { nowMs: NOW });
    expect(result.enabled).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it('exports a pending day: PUT → manifest → warm delete, with a real sha256', async () => {
    const rows = [
      { node_id: 'n1', bucket: new Date(DAY).toISOString(), sample_count: 60 },
      { node_id: 'n1', bucket: new Date(DAY + HOUR_MS).toISOString(), sample_count: 61 },
    ];
    const { q, queries } = makeExportFake({ days: [new Date(DAY).toISOString()], rowsPerDay: rows });
    const puts: Array<{ key: string; body: string }> = [];
    const result = await runColdExportPass(q, makeCfg(), {
      nowMs: NOW,
      putObject: async (key, body) => { puts.push({ key, body }); },
    });

    expect(result.error).toBeUndefined();
    expect(result.exported).toHaveLength(1);
    const exported = result.exported[0]!;
    const expectedKey = 'metrics-cold/node_metrics_hourly/2026/04/10/node_metrics_hourly_2026-04-10.ndjson';
    expect(exported.objectKey).toBe(expectedKey);
    expect(exported.rows).toBe(2);
    expect(exported.deletedFromWarm).toBe(true);

    expect(puts).toHaveLength(1);
    expect(puts[0]?.key).toBe(expectedKey);
    expect(exported.sha256).toBe(sha256Hex(puts[0]!.body));
    expect(parseRollupsNdjson(puts[0]!.body)).toHaveLength(2);

    const insert = queries.find((c) => /INSERT INTO skynet\.cold_tier_exports/.test(c.text));
    expect(insert?.params?.[1]).toBe(expectedKey);
    expect(insert?.params?.[6]).toBe(exported.sha256);
    const del = queries.find((c) => /DELETE FROM skynet\.node_metrics_hourly/.test(c.text));
    expect(del).toBeDefined();
  });

  it('skips days already in the manifest and reports the remaining backlog', async () => {
    const key = buildColdObjectKey('metrics-cold/', DAY);
    const { q, queries } = makeExportFake({
      days: [new Date(DAY).toISOString()],
      alreadyExported: [key],
    });
    const result = await runColdExportPass(q, makeCfg(), { nowMs: NOW, putObject: async () => {} });
    expect(result.exported).toEqual([]);
    expect(result.pendingDays).toBe(0);
    expect(queries.some((c) => /INSERT INTO skynet\.cold_tier_exports/.test(c.text))).toBe(false);
  });

  it('respects the per-run day budget', async () => {
    const days = [0, 1, 2, 3, 4].map((i) => new Date(DAY + i * DAY_MS).toISOString());
    const { q } = makeExportFake({
      days,
      rowsPerDay: [{ node_id: 'n1', bucket: new Date(DAY).toISOString(), sample_count: 1 }],
    });
    const result = await runColdExportPass(q, makeCfg({ maxExportDaysPerRun: 2 }), {
      nowMs: NOW,
      putObject: async () => {},
    });
    expect(result.exported).toHaveLength(2);
    expect(result.pendingDays).toBe(5);
  });

  it('records the error and never deletes warm rows when the PUT fails', async () => {
    const { q, queries } = makeExportFake({
      days: [new Date(DAY).toISOString()],
      rowsPerDay: [{ node_id: 'n1', bucket: new Date(DAY).toISOString(), sample_count: 1 }],
    });
    const result = await runColdExportPass(q, makeCfg(), {
      nowMs: NOW,
      putObject: async () => { throw new Error('S3 unreachable'); },
    });
    expect(result.error).toContain('S3 unreachable');
    expect(result.exported).toEqual([]);
    expect(queries.some((c) => /DELETE FROM skynet\.node_metrics_hourly/.test(c.text))).toBe(false);
  });

  it('keeps warm rows when deleteAfterExport is false', async () => {
    const { q, queries } = makeExportFake({
      days: [new Date(DAY).toISOString()],
      rowsPerDay: [{ node_id: 'n1', bucket: new Date(DAY).toISOString(), sample_count: 1 }],
    });
    const result = await runColdExportPass(q, makeCfg({ deleteAfterExport: false }), {
      nowMs: NOW,
      putObject: async () => {},
    });
    expect(result.exported[0]?.deletedFromWarm).toBe(false);
    expect(queries.some((c) => /DELETE FROM skynet\.node_metrics_hourly/.test(c.text))).toBe(false);
  });
});

// =============================================================================
// Cold read path
// =============================================================================

describe('fetchColdHistory (#681)', () => {
  const fromMs = DAY;
  const toMs = DAY + DAY_MS;

  function coldQ(manifest: any[]) {
    return async (text: string): Promise<{ rows: any[] }> => {
      if (/FROM skynet\.cold_tier_exports/.test(text)) return { rows: manifest };
      return { rows: [] };
    };
  }

  it('returns [] when the cold tier is disabled', async () => {
    const cfg = makeCfg();
    cfg.coldTier.enabled = false;
    const points = await fetchColdHistory(coldQ([]), cfg, 'n1', fromMs, toMs);
    expect(points).toEqual([]);
  });

  it('fetches manifest objects and filters to the node and range', async () => {
    const manifest = [
      { object_key: 'k1', range_start: new Date(fromMs), range_end: new Date(toMs) },
    ];
    const ndjson = serializeRollupsToNdjson([
      { node_id: 'n1', bucket: new Date(DAY + HOUR_MS).toISOString(), avg_peer_count: 20 },
      { node_id: 'n2', bucket: new Date(DAY + HOUR_MS).toISOString(), avg_peer_count: 99 }, // other node
      { node_id: 'n1', bucket: new Date(DAY + 30 * DAY_MS).toISOString(), avg_peer_count: 5 }, // out of range
    ]);
    const points = await fetchColdHistory(coldQ(manifest), makeCfg(), 'n1', fromMs, toMs, {
      getObject: async () => ndjson,
    });
    expect(points).toHaveLength(1);
    expect(points[0]?.peer_count).toBe(20);
    expect(points[0]?.timestamp).toBe(new Date(DAY + HOUR_MS).toISOString());
  });

  it('skips unreadable objects instead of failing the whole query', async () => {
    const manifest = [
      { object_key: 'broken', range_start: new Date(fromMs), range_end: new Date(toMs) },
      { object_key: 'good', range_start: new Date(fromMs), range_end: new Date(toMs) },
    ];
    const ndjson = serializeRollupsToNdjson([
      { node_id: 'n1', bucket: new Date(DAY + 2 * HOUR_MS).toISOString(), avg_peer_count: 7 },
    ]);
    const points = await fetchColdHistory(coldQ(manifest), makeCfg(), 'n1', fromMs, toMs, {
      getObject: async (key) => {
        if (key === 'broken') throw new Error('HTTP 404');
        return ndjson;
      },
    });
    expect(points).toHaveLength(1);
    expect(points[0]?.peer_count).toBe(7);
  });
});

// =============================================================================
// Lifecycle orchestration
// =============================================================================

describe('runMetricRetentionLifecycle (#681)', () => {
  it('tolerates the rollup function missing (migration 198 not applied)', async () => {
    const q = async (text: string): Promise<{ rows: any[] }> => {
      if (/rollup_node_metrics_1h/.test(text)) throw new Error('relation skynet.node_metrics_hourly does not exist');
      return { rows: [] };
    };
    const result = await runMetricRetentionLifecycle(q, makeCfg());
    expect('skipped' in result.rollup && result.rollup.skipped).toBe(true);
    expect(result.coldExport.enabled).toBe(true);
    expect(result.stall).toBeDefined();
  });

  it('runs rollup then cold export on a healthy system, and reports the lifecycle unstalled', async () => {
    // runMetricRetentionLifecycle's stall check defaults nowMs to Date.now() (it has no override
    // param), so the "newest bucket" fixture must be relative to real time, not the fixed NOW.
    const q = async (text: string): Promise<{ rows: any[] }> => {
      if (/rollup_node_metrics_1h/.test(text)) return { rows: [{ buckets: 3 }] };
      if (/SELECT DISTINCT date_trunc\('day'/.test(text)) return { rows: [] };
      if (/MAX\(bucket\)/.test(text)) return { rows: [{ newest: new Date(Date.now() - 24 * HOUR_MS).toISOString() }] };
      return { rows: [] };
    };
    const result = await runMetricRetentionLifecycle(q, makeCfg());
    expect('bucketsUpserted' in result.rollup && result.rollup.bucketsUpserted).toBe(3);
    expect(result.coldExport.exported).toEqual([]);
    expect(result.stall.measured).toBe(true);
    expect(result.stall.stalled).toBe(false);
  });
});

// =============================================================================
// #886: cold-tier "unconfigured" reason (measured-contract convention)
// =============================================================================

describe('coldTierUnconfiguredReason (#886)', () => {
  it('returns null once the cold tier is fully configured', () => {
    expect(
      coldTierUnconfiguredReason({
        enabled: true,
        bucket: 'b',
        region: 'us-east-1',
        prefix: 'metrics-cold/',
        accessKeyId: 'a',
        secretAccessKey: 's',
      })
    ).toBeNull();
  });

  it('names every missing env var, not just the first', () => {
    const reason = coldTierUnconfiguredReason({
      enabled: false,
      bucket: '',
      region: 'us-east-1',
      prefix: 'metrics-cold/',
      accessKeyId: '',
      secretAccessKey: '',
    });
    expect(reason).toContain('METRICS_COLD_TIER_BUCKET');
    expect(reason).toContain('METRICS_COLD_TIER_ACCESS_KEY_ID');
    expect(reason).toContain('METRICS_COLD_TIER_SECRET_ACCESS_KEY');
  });

  it('names only the actually-missing var when only one is unset', () => {
    const reason = coldTierUnconfiguredReason({
      enabled: false,
      bucket: 'b',
      region: 'us-east-1',
      prefix: 'metrics-cold/',
      accessKeyId: 'a',
      secretAccessKey: '',
    });
    expect(reason).toContain('METRICS_COLD_TIER_SECRET_ACCESS_KEY');
    expect(reason).not.toContain('METRICS_COLD_TIER_BUCKET');
    expect(reason).not.toContain('METRICS_COLD_TIER_ACCESS_KEY_ID');
  });
});

// =============================================================================
// #886: retention status surfaces the cold-tier gap and stall assessment
// =============================================================================

describe('getMetricRetentionStatus (#886)', () => {
  it('reports exportCapability as unmeasured with a reason when the cold tier is off, and surfaces the warm backlog', async () => {
    const q = async (text: string): Promise<{ rows: any[] }> => {
      if (/FROM skynet\.node_metrics_hourly/.test(text) && /MIN\(bucket\)/.test(text)) {
        return { rows: [{ rows: '1000', nodes: '5', oldest: new Date(NOW - 100 * DAY_MS), newest: new Date(NOW - 24 * HOUR_MS) }] };
      }
      if (/SELECT DISTINCT date_trunc\('day'/.test(text)) {
        return { rows: [{ day: new Date(NOW - 100 * DAY_MS) }, { day: new Date(NOW - 95 * DAY_MS) }] };
      }
      if (/SELECT object_key FROM skynet\.cold_tier_exports/.test(text)) return { rows: [] };
      if (/MAX\(bucket\) AS newest/.test(text)) return { rows: [{ newest: new Date(NOW - 24 * HOUR_MS) }] };
      return { rows: [] };
    };
    const cfg = makeCfg({
      coldTier: {
        enabled: false,
        bucket: '',
        region: 'us-east-1',
        prefix: 'metrics-cold/',
        accessKeyId: '',
        secretAccessKey: '',
      },
    });
    const status = await getMetricRetentionStatus(q, cfg);

    expect(status.cold.exportCapability.measured).toBe(false);
    if (!status.cold.exportCapability.measured) {
      expect(status.cold.exportCapability.reason).toMatch(/METRICS_COLD_TIER/);
    }
    // Backlog visibility must not depend on the cold tier being configured (#886).
    expect(status.cold.pendingExportDays).toBe(2);
  });

  it('reports exportCapability as measured when the cold tier is configured', async () => {
    const q = async (): Promise<{ rows: any[] }> => ({ rows: [] });
    const status = await getMetricRetentionStatus(q, makeCfg());
    expect(status.cold.exportCapability.measured).toBe(true);
  });
});

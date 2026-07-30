/**
 * Tests for issue #690 — SkyNet self-monitoring ("who watches the watcher").
 *
 * Covers the pure status helpers, the producer upsert (including the
 * graceful path when migration 143 is missing), the consumer snapshot built
 * from the global @/lib/db mock, and a static guard on migration 143.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { mockQuery } from '@/lib/test-utils';
import {
  SELF_METRIC,
  freshnessStatus,
  queueDepthStatus,
  collectorErrorRate,
  recordSelfMetric,
  getSelfMetricRows,
  computeIngestorLag,
  buildSelfMonitoringSnapshot,
  INGESTOR_LAG_WARN_SECONDS,
  INGESTOR_LAG_CRIT_SECONDS,
} from '@/lib/self-monitor';

describe('self-monitor pure helpers (#690)', () => {
  it('freshnessStatus maps age to up/degraded/down/unknown', () => {
    expect(freshnessStatus(null, 120, 300)).toBe('unknown');
    expect(freshnessStatus(NaN, 120, 300)).toBe('unknown');
    expect(freshnessStatus(30, 120, 300)).toBe('up');
    expect(freshnessStatus(120, 120, 300)).toBe('degraded');
    expect(freshnessStatus(299, 120, 300)).toBe('degraded');
    expect(freshnessStatus(300, 120, 300)).toBe('down');
  });

  it('queueDepthStatus maps buffered bytes to status', () => {
    expect(queueDepthStatus(null)).toBe('unknown');
    expect(queueDepthStatus(0)).toBe('up');
    expect(queueDepthStatus(4 * 1024 * 1024)).toBe('degraded');
    expect(queueDepthStatus(16 * 1024 * 1024)).toBe('down');
  });

  it('collectorErrorRate is null before the first cycle', () => {
    expect(collectorErrorRate(0, 0)).toBeNull();
    expect(collectorErrorRate(5, 0)).toBeNull();
    expect(collectorErrorRate(1, 4)).toBe(0.25);
  });

  it('ships sane default lag thresholds', () => {
    expect(INGESTOR_LAG_WARN_SECONDS).toBe(120);
    expect(INGESTOR_LAG_CRIT_SECONDS).toBe(300);
  });
});

describe('recordSelfMetric (#690)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('upserts into skynet.self_metrics without throwing', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await expect(
      recordSelfMetric(SELF_METRIC.COLLECTOR_CYCLES_TOTAL, 7, { foo: 'bar' })
    ).resolves.toBeUndefined();
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO skynet\.self_metrics/);
    expect(sql).toMatch(/ON CONFLICT \(metric\) DO UPDATE/);
    expect(params[0]).toBe(SELF_METRIC.COLLECTOR_CYCLES_TOTAL);
    expect(params[1]).toBe(7);
  });

  it('swallows a missing migration-143 table (logs once, stops writing)', async () => {
    vi.resetModules();
    const fresh = await import('@/lib/self-monitor');
    mockQuery.mockRejectedValue(new Error('relation "skynet.self_metrics" does not exist'));
    await expect(
      fresh.recordSelfMetric(SELF_METRIC.WS_QUEUE_DEPTH, 1024)
    ).resolves.toBeUndefined();
    // Second call short-circuits on the cached storage-missing flag.
    await fresh.recordSelfMetric(SELF_METRIC.WS_QUEUE_DEPTH, 2048);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});

describe('consumers (#690)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('getSelfMetricRows reports storageReady=false when the table is missing', async () => {
    mockQuery.mockRejectedValue(new Error('relation "skynet.self_metrics" does not exist'));
    const { rows, storageReady } = await getSelfMetricRows();
    expect(rows).toEqual([]);
    expect(storageReady).toBe(false);
  });

  it('computeIngestorLag derives last block + lag seconds', async () => {
    const ingestAt = new Date(Date.now() - 12_000).toISOString();
    mockQuery.mockResolvedValue({ rows: [{ last_block: '89234567', last_ingest: ingestAt }] });
    const lag = await computeIngestorLag();
    expect(lag.lastBlockIngested).toBe(89234567);
    expect(lag.lastIngestAt).toBe(ingestAt);
    expect(lag.lagSeconds).toBeGreaterThanOrEqual(11);
    expect(lag.lagSeconds).toBeLessThan(30);
  });

  it('computeIngestorLag returns nulls on DB failure (never throws)', async () => {
    mockQuery.mockRejectedValue(new Error('connection refused'));
    const lag = await computeIngestorLag();
    expect(lag).toEqual({ lastBlockIngested: null, lastIngestAt: null, lagSeconds: null });
  });

  it('buildSelfMonitoringSnapshot rolls all components up', async () => {
    const now = new Date().toISOString();
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('skynet.self_metrics')) {
        return {
          rows: [
            { metric: SELF_METRIC.COLLECTOR_LAST_CYCLE, value: 4200, detail: { nodes_collected: 5, nodes_failed: 1 }, updated_at: now },
            { metric: SELF_METRIC.COLLECTOR_DB_WRITE_LATENCY, value: 35, detail: {}, updated_at: now },
            { metric: SELF_METRIC.COLLECTOR_CYCLES_TOTAL, value: 100, detail: {}, updated_at: now },
            { metric: SELF_METRIC.COLLECTOR_ERRORS_TOTAL, value: 4, detail: {}, updated_at: now },
            { metric: SELF_METRIC.WS_QUEUE_DEPTH, value: 2048, detail: {}, updated_at: now },
            { metric: SELF_METRIC.WS_CLIENTS, value: 3, detail: {}, updated_at: now },
          ],
        };
      }
      // #health-perf: computeIngestorLag now issues TWO queries — an
      // index-driven ORDER BY/LIMIT 1 for last_ingest (so a stale
      // ingestor still reports a real lag rather than null) and a
      // 15-minute bounded MAX for last_block. The old single unbounded
      // aggregate scanned 12.28M rows at 903ms.
      if (sql.includes('ORDER BY collected_at DESC')) {
        return { rows: [{ last_ingest: now }] };
      }
      if (sql.includes('MAX(block_height)')) {
        return { rows: [{ last_block: '89234567' }] };
      }
      if (sql.includes('rpc_probe_results')) {
        return {
          rows: [
            { endpoint_url: 'https://rpc.xdc.org', total: '10', ok: '9', avg_latency_ms: 120, last_ok: true },
          ],
        };
      }
      return { rows: [] };
    });

    const snap = await buildSelfMonitoringSnapshot();

    expect(snap.storageReady).toBe(true);
    expect(snap.ingestor.lastBlockIngested).toBe(89234567);
    expect(snap.ingestor.status).toBe('up');
    expect(snap.collector.lastCycleMs).toBe(4200);
    expect(snap.collector.dbWriteLatencyMs).toBe(35);
    expect(snap.collector.nodesCollected).toBe(5);
    expect(snap.collector.nodesFailed).toBe(1);
    expect(snap.collector.errorRate).toBeCloseTo(0.04);
    expect(snap.collector.status).toBe('up');
    expect(snap.websocket.queueDepthBytes).toBe(2048);
    expect(snap.websocket.clients).toBe(3);
    expect(snap.websocket.status).toBe('up');
    expect(snap.rpcEndpointsReady).toBe(true);
    expect(snap.rpcEndpoints).toHaveLength(1);
    expect(snap.rpcEndpoints[0]).toMatchObject({ endpoint: 'https://rpc.xdc.org', ok: 9, total: 10, lastOk: true });
  });

  it('flags a stalled ingestor and collector as down', async () => {
    const stale = new Date(Date.now() - 600_000).toISOString();
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('skynet.self_metrics')) {
        return {
          rows: [
            { metric: SELF_METRIC.COLLECTOR_LAST_CYCLE, value: 1000, detail: {}, updated_at: stale },
          ],
        };
      }
      // #health-perf: computeIngestorLag now issues TWO queries — an
      // index-driven ORDER BY/LIMIT 1 for last_ingest (so a stale
      // ingestor still reports a real lag rather than null) and a
      // 15-minute bounded MAX for last_block. The old single unbounded
      // aggregate scanned 12.28M rows at 903ms.
      if (sql.includes('ORDER BY collected_at DESC')) {
        return { rows: [{ last_ingest: stale }] };
      }
      if (sql.includes('MAX(block_height)')) {
        return { rows: [{ last_block: '100' }] };
      }
      if (sql.includes('rpc_probe_results')) {
        throw new Error('relation "skynet.rpc_probe_results" does not exist');
      }
      return { rows: [] };
    });

    const snap = await buildSelfMonitoringSnapshot();
    expect(snap.ingestor.status).toBe('down');
    expect(snap.collector.status).toBe('down');
    expect(snap.websocket.status).toBe('unknown'); // no ws-server samples yet
    expect(snap.rpcEndpointsReady).toBe(false);
    expect(snap.rpcEndpoints).toEqual([]);
  });
});

describe('migration 143 — self_metrics table (#690)', () => {
  const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
  const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '143_self_metrics.up.sql'), 'utf-8');
  const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '143_self_metrics.down.sql'), 'utf-8');

  it('creates skynet.self_metrics with the columns producers write', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.self_metrics\b/i);
    for (const column of ['metric', 'value', 'detail', 'updated_at']) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('rolls the table back', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.self_metrics/i);
  });
});

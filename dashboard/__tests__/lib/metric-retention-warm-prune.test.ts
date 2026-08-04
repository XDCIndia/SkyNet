/**
 * Tests for #886 — bounding node_metrics_hourly (warm-tier) growth WITHOUT
 * requiring an S3 integration.
 *
 * Context: #1039 made the cold-tier export's silence honest (a named
 * `reason` instead of a bare no-op), but that alone did not bound warm-tier
 * growth, because the cold export is the only thing that ever deleted
 * `node_metrics_hourly` rows. With the cold tier unconfigured (the
 * production state — `cold_tier_exports` measured at 0 rows), rollups
 * accumulated forever.
 *
 * `runWarmPrunePass` closes that gap:
 *  - cold tier configured: only a safety net for days ALREADY recorded in
 *    `cold_tier_exports` but still present in the warm table. An un-exported
 *    day past the boundary must never be force-deleted here — that decision
 *    belongs to `runColdExportPass` alone.
 *  - cold tier unconfigured: explicit, logged deletion past the warm window,
 *    since that data will never be archived otherwise.
 *  - Both branches reuse the ctid-batched, capped DELETE shape from
 *    `runRawPrunePass`, and the boundary is clamped so a misconfigured
 *    (too-short) `rollupHotRetentionDays` can never reach into rows more
 *    recent than one rollup cycle (`rollupAfterHours`).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runWarmPrunePass, buildColdObjectKey, HOUR_MS, DAY_MS, type MetricRetentionConfig } from '@/lib/metric-retention';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
import { logger } from '@/lib/logger';

const NOW = Date.UTC(2026, 7, 4, 12, 0, 0); // 2026-08-04T12:00:00Z

function makeCfg(overrides: Partial<MetricRetentionConfig> = {}): MetricRetentionConfig {
  return {
    rollupAfterHours: 24,
    rawHotRetentionDays: 90,
    rollupHotRetentionDays: 90,
    coldTier: {
      enabled: false,
      bucket: '',
      region: 'us-east-1',
      prefix: 'metrics-cold/',
      accessKeyId: '',
      secretAccessKey: '',
    },
    deleteAfterExport: true,
    maxExportDaysPerRun: 7,
    ...overrides,
  };
}

function coldEnabledCfg(overrides: Partial<MetricRetentionConfig> = {}): MetricRetentionConfig {
  return makeCfg({
    coldTier: {
      enabled: true,
      bucket: 'skynet-cold',
      region: 'us-east-1',
      prefix: 'metrics-cold/',
      accessKeyId: 'AKID',
      secretAccessKey: 'SECRET',
    },
    ...overrides,
  });
}

/** UTC day well past any reasonable 90-day boundary from NOW. */
const OLD_DAY = Date.UTC(2026, 3, 1); // 2026-04-01, ~125 days before NOW

beforeEach(() => {
  vi.clearAllMocks();
});

// =============================================================================
// Cold tier configured: archived-safety-net branch only
// =============================================================================

describe('runWarmPrunePass — cold tier configured (#886)', () => {
  it('deletes nothing when no day past the boundary has been exported yet', async () => {
    const queries: Array<{ text: string; params?: unknown[] }> = [];
    const q = vi.fn(async (text: string, params?: unknown[]) => {
      queries.push({ text, params });
      if (/SELECT DISTINCT date_trunc\('day'/.test(text)) {
        return { rows: [{ day: new Date(OLD_DAY) }] };
      }
      if (/SELECT object_key FROM skynet\.cold_tier_exports/.test(text)) {
        // Nothing exported yet — the day is a real backlog, not a safety-net target.
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${text}`);
    });

    const result = await runWarmPrunePass(q as never, coldEnabledCfg(), NOW);

    expect(result.mode).toBe('archived-safety-net');
    expect(result.deleted).toBe(0);
    expect(result.daysConsidered).toBe(1);
    // Must never issue a DELETE for a day that hasn't been recorded in the manifest.
    expect(queries.some((c) => /DELETE FROM skynet\.node_metrics_hourly/.test(c.text))).toBe(false);
  });

  it('cleans up rows for a day already recorded in cold_tier_exports (safety net)', async () => {
    const key = buildColdObjectKey('metrics-cold/', OLD_DAY);
    const queries: Array<{ text: string; params?: unknown[] }> = [];
    const q = vi.fn(async (text: string, params?: unknown[]) => {
      queries.push({ text, params });
      if (/SELECT DISTINCT date_trunc\('day'/.test(text)) {
        return { rows: [{ day: new Date(OLD_DAY) }] };
      }
      if (/SELECT object_key FROM skynet\.cold_tier_exports/.test(text)) {
        return { rows: [{ object_key: key }] };
      }
      if (/DELETE FROM skynet\.node_metrics_hourly/.test(text)) {
        return { rows: [], rowCount: 1234 };
      }
      throw new Error(`unexpected query: ${text}`);
    });

    const result = await runWarmPrunePass(q as never, coldEnabledCfg(), NOW);

    expect(result.mode).toBe('archived-safety-net');
    expect(result.deleted).toBe(1234);
    expect(result.capped).toBe(false);
    const del = queries.find((c) => /DELETE FROM skynet\.node_metrics_hourly/.test(c.text));
    expect(del?.params?.[0]).toEqual(new Date(OLD_DAY));
    expect(del?.params?.[1]).toEqual(new Date(OLD_DAY + DAY_MS));
    expect(logger.info).toHaveBeenCalled();
  });

  it('is skipped (never deletes) when deleteAfterExport is false', async () => {
    const q = vi.fn(async (text: string) => {
      throw new Error(`must not query at all when skipped: ${text}`);
    });

    const result = await runWarmPrunePass(q as never, coldEnabledCfg({ deleteAfterExport: false }), NOW);

    expect(result.mode).toBe('skipped');
    expect(result.deleted).toBe(0);
    expect(result.reason).toMatch(/deleteAfterExport=false/);
    expect(q).not.toHaveBeenCalled();
  });
});

// =============================================================================
// Cold tier unconfigured: explicit, logged deletion
// =============================================================================

describe('runWarmPrunePass — cold tier unconfigured (#886)', () => {
  it('prunes past the warm window explicitly, with a loud log naming why', async () => {
    const deletes: unknown[][] = [];
    const q = vi.fn(async (text: string, params?: unknown[]) => {
      expect(text).toMatch(/DELETE FROM skynet\.node_metrics_hourly/);
      deletes.push(params ?? []);
      return { rows: [], rowCount: 500 };
    });

    const result = await runWarmPrunePass(q as never, makeCfg(), NOW);

    expect(result.mode).toBe('unarchived-explicit');
    expect(result.deleted).toBe(500);
    expect(result.reason).toMatch(/METRICS_COLD_TIER_BUCKET/);
    expect(deletes).toHaveLength(1);
    // Explicit AND logged — never silent (this is the crux of #886's remaining gap).
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/pruning node_metrics_hourly rows past the warm retention window/),
      expect.objectContaining({ reason: expect.stringContaining('METRICS_COLD_TIER_BUCKET') })
    );
  });

  it('does not log the "pruned" summary line when nothing was past the boundary', async () => {
    const q = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const result = await runWarmPrunePass(q as never, makeCfg(), NOW);
    expect(result.deleted).toBe(0);
    // The "unconfigured, will accumulate" warning always fires; the separate
    // "pruned N rows" info-level summary should not, since nothing happened.
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('batches rather than issuing one unbounded DELETE, and reports being capped', async () => {
    let i = 0;
    const perBatch = Array(50).fill(50_000);
    const q = vi.fn(async () => {
      const n = perBatch[i] ?? 0;
      i += 1;
      return { rows: [], rowCount: n };
    });

    const result = await runWarmPrunePass(q as never, makeCfg(), NOW);

    expect(result.capped).toBe(true);
    expect(result.batches).toBeLessThanOrEqual(20);
    expect(q).toHaveBeenCalledTimes(result.batches);
    expect(result.deleted).toBe(result.batches * 50_000);
  });

  it('stops early and reports not-capped once a batch comes back short', async () => {
    const perBatch = [50_000, 1_234];
    let i = 0;
    const q = vi.fn(async () => {
      const n = perBatch[i] ?? 0;
      i += 1;
      return { rows: [], rowCount: n };
    });

    const result = await runWarmPrunePass(q as never, makeCfg(), NOW);

    expect(result.capped).toBe(false);
    expect(result.batches).toBe(2);
    expect(result.deleted).toBe(51_234);
  });

  it('every DELETE carries a row-count LIMIT — never an unqualified DELETE', async () => {
    const params: unknown[][] = [];
    const q = vi.fn(async (_text: string, p?: unknown[]) => {
      params.push(p ?? []);
      return { rows: [], rowCount: 10 };
    });
    await runWarmPrunePass(q as never, makeCfg(), NOW);
    expect(params[0]![1]).toBe(50_000);
  });
});

// =============================================================================
// Boundary clamp: a misconfigured (too-short) warm window cannot delete
// recent data.
// =============================================================================

describe('runWarmPrunePass — boundary clamp (#886)', () => {
  it('clamps the deletion boundary to rollupAfterHours when rollupHotRetentionDays is misconfigured far too small', async () => {
    // A near-zero warm window would otherwise ask to delete almost everything
    // right up to "now" — the clamp must hold the boundary back to at least
    // one full rollup cycle (rollupAfterHours) before now.
    const cfg = makeCfg({ rollupHotRetentionDays: 0.0001, rollupAfterHours: 24 });
    const params: unknown[][] = [];
    const q = vi.fn(async (_text: string, p?: unknown[]) => {
      params.push(p ?? []);
      return { rows: [], rowCount: 0 };
    });

    const result = await runWarmPrunePass(q as never, cfg, NOW);

    const usedBoundaryMs = new Date(String(params[0]![0])).getTime();
    const rollupSafetyBoundaryMs = NOW - 24 * HOUR_MS;
    // The clamp must win: boundary used is at least as old as (NOW - rollupAfterHours),
    // never newer (i.e. never closer to "now" than that safety margin).
    expect(usedBoundaryMs).toBeLessThanOrEqual(rollupSafetyBoundaryMs);
    expect(new Date(result.boundary).getTime()).toBe(usedBoundaryMs);
  });

  it('uses the configured retention boundary when it is the more conservative (older) of the two', async () => {
    const cfg = makeCfg({ rollupHotRetentionDays: 90, rollupAfterHours: 24 });
    const params: unknown[][] = [];
    const q = vi.fn(async (_text: string, p?: unknown[]) => {
      params.push(p ?? []);
      return { rows: [], rowCount: 0 };
    });

    await runWarmPrunePass(q as never, cfg, NOW);

    const usedBoundaryMs = new Date(String(params[0]![0])).getTime();
    const ninetyDaysAgo = NOW - 90 * DAY_MS;
    expect(Math.abs(usedBoundaryMs - ninetyDaysAgo)).toBeLessThan(1000);
  });
});

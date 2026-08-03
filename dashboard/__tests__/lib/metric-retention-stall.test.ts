/**
 * Tests for #886's retention-lifecycle stall alert (lib/metric-retention.ts).
 *
 * #886's actual incident: the hourly rollup re-aggregated all history every
 * run and timed out at DB_STATEMENT_TIMEOUT for ~4 days, each timeout
 * growing the backlog for the next run. Nobody noticed, because
 * runMetricRetentionLifecycle catches runRollupPass's exception itself and
 * downgrades it to `{ skipped: true }` — it never rethrows to
 * services/background-jobs.ts's scheduleJob(), so lib/job-monitor.ts's
 * generic "N consecutive failures" alert never fired. The job scheduler kept
 * reporting the job as started and successful every hour throughout.
 *
 * So "did the job start" is deliberately NOT what these tests check. They
 * check the data-level signal instead: node_metrics_hourly's newest bucket
 * falling behind NOW() past the configured rollup lag, and/or raw
 * node_metrics rows surviving past the prune+grace boundary.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  assessRetentionStall,
  assessCurrentRetentionStall,
  checkMetricRetentionStall,
  DEFAULT_STALL_CONFIG,
  retentionStallConfigFromEnv,
  HOUR_MS,
  DAY_MS,
  type MetricRetentionConfig,
} from '@/lib/metric-retention';

const NOW = Date.UTC(2026, 6, 27, 12, 0, 0); // 2026-07-27T12:00:00Z

const cfg = {
  rollupAfterHours: 24,
  rawHotRetentionDays: 7,
} as Pick<MetricRetentionConfig, 'rollupAfterHours' | 'rawHotRetentionDays'>;

// =============================================================================
// retentionStallConfigFromEnv
// =============================================================================

describe('retentionStallConfigFromEnv (#886)', () => {
  it('applies documented defaults', () => {
    const stallCfg = retentionStallConfigFromEnv({});
    expect(stallCfg).toEqual(DEFAULT_STALL_CONFIG);
  });

  it('parses overrides and ignores garbage', () => {
    expect(
      retentionStallConfigFromEnv({ METRICS_RETENTION_STALL_GRACE_HOURS: '12', METRICS_RETENTION_STALL_RAW_GRACE_DAYS: '5' })
    ).toEqual({ rollupStallGraceHours: 12, rawPruneStallGraceDays: 5 });
    expect(
      retentionStallConfigFromEnv({ METRICS_RETENTION_STALL_GRACE_HOURS: 'nope' })
    ).toEqual(DEFAULT_STALL_CONFIG);
  });
});

// =============================================================================
// assessRetentionStall — pure, no I/O
// =============================================================================

describe('assessRetentionStall (#886)', () => {
  it('is not stalled at steady state (lag within rollupAfterHours + grace)', () => {
    // Healthy hourly rollup: newest bucket is always roughly rollupAfterHours old.
    const a = assessRetentionStall(
      {
        newestRollupBucketMs: NOW - cfg.rollupAfterHours * HOUR_MS,
        hasRollupableRawBacklog: true,
        rawRowsPastGraceBoundary: 0,
        nowMs: NOW,
      },
      cfg
    );
    expect(a.stalled).toBe(false);
    expect(a.reasons).toEqual([]);
    expect(a.rollupLagHours).toBeCloseTo(cfg.rollupAfterHours, 5);
  });

  it('fires when the rollup lag exceeds rollupAfterHours + grace', () => {
    const allowed = cfg.rollupAfterHours + DEFAULT_STALL_CONFIG.rollupStallGraceHours;
    const a = assessRetentionStall(
      {
        // One hour past the allowance — the death-spiral shape: lag growing past the tolerance.
        newestRollupBucketMs: NOW - (allowed + 1) * HOUR_MS,
        hasRollupableRawBacklog: true,
        rawRowsPastGraceBoundary: 0,
        nowMs: NOW,
      },
      cfg
    );
    expect(a.stalled).toBe(true);
    expect(a.reasons.some((r) => /newest bucket is/.test(r))).toBe(true);
    expect(a.rollupLagHours).toBeCloseTo(allowed + 1, 5);
  });

  it('does not fire exactly at the boundary, only strictly past it', () => {
    const allowed = cfg.rollupAfterHours + DEFAULT_STALL_CONFIG.rollupStallGraceHours;
    const atBoundary = assessRetentionStall(
      { newestRollupBucketMs: NOW - allowed * HOUR_MS, hasRollupableRawBacklog: true, rawRowsPastGraceBoundary: 0, nowMs: NOW },
      cfg
    );
    expect(atBoundary.stalled).toBe(false);
  });

  it('flags a rollup that has never produced a single bucket when raw data is waiting for it', () => {
    const a = assessRetentionStall(
      { newestRollupBucketMs: null, hasRollupableRawBacklog: true, rawRowsPastGraceBoundary: 0, nowMs: NOW },
      cfg
    );
    expect(a.stalled).toBe(true);
    expect(a.reasons.some((r) => /no rows at all/.test(r))).toBe(true);
    expect(a.rollupLagHours).toBeNull();
  });

  it('does not flag a fresh system with no rollups yet and nothing old enough to roll up', () => {
    const a = assessRetentionStall(
      { newestRollupBucketMs: null, hasRollupableRawBacklog: false, rawRowsPastGraceBoundary: 0, nowMs: NOW },
      cfg
    );
    expect(a.stalled).toBe(false);
    expect(a.reasons).toEqual([]);
  });

  it('fires on raw rows surviving past the prune+grace boundary, independent of rollup lag', () => {
    const a = assessRetentionStall(
      {
        newestRollupBucketMs: NOW - cfg.rollupAfterHours * HOUR_MS, // rollup itself healthy
        hasRollupableRawBacklog: true,
        rawRowsPastGraceBoundary: 42,
        nowMs: NOW,
      },
      cfg
    );
    expect(a.stalled).toBe(true);
    expect(a.reasons.some((r) => /42.*raw node_metrics/.test(r))).toBe(true);
    expect(a.rawRowsPastGraceBoundaryCapped).toBe(false);
  });

  it('marks the raw count as capped when it hits the sweep budget', () => {
    const RAW_STALL_COUNT_CAP = 20 * 50_000; // RAW_PRUNE_MAX_BATCHES * RAW_PRUNE_BATCH_ROWS
    const a = assessRetentionStall(
      {
        newestRollupBucketMs: NOW - cfg.rollupAfterHours * HOUR_MS,
        hasRollupableRawBacklog: true,
        rawRowsPastGraceBoundary: RAW_STALL_COUNT_CAP,
        nowMs: NOW,
      },
      cfg
    );
    expect(a.rawRowsPastGraceBoundaryCapped).toBe(true);
    expect(a.reasons.some((r) => r.includes(`${RAW_STALL_COUNT_CAP}+`))).toBe(true);
  });

  it('respects a custom stall config (tighter grace fires sooner)', () => {
    const tight = { rollupStallGraceHours: 1, rawPruneStallGraceDays: 1 };
    const a = assessRetentionStall(
      {
        newestRollupBucketMs: NOW - (cfg.rollupAfterHours + 2) * HOUR_MS,
        hasRollupableRawBacklog: true,
        rawRowsPastGraceBoundary: 0,
        nowMs: NOW,
      },
      cfg,
      tight
    );
    expect(a.stalled).toBe(true);
  });
});

// =============================================================================
// assessCurrentRetentionStall — DB reads, no alert side effects
// =============================================================================

function fakeQuery(opts: {
  newestBucketIso?: string | null;
  hasRawBacklog?: boolean;
  rawPastGraceCount?: number;
  throwOnBucketQuery?: boolean;
}) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const q = vi.fn(async (text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number }> => {
    calls.push({ text, params });
    if (/MAX\(bucket\) AS newest/.test(text)) {
      if (opts.throwOnBucketQuery) throw new Error('relation "skynet.node_metrics_hourly" does not exist');
      return { rows: [{ newest: opts.newestBucketIso ?? null }] };
    }
    if (/EXISTS \(SELECT 1 FROM skynet\.node_metrics WHERE collected_at < \$1\) AS has_backlog/.test(text)) {
      return { rows: [{ has_backlog: opts.hasRawBacklog ?? false }] };
    }
    if (/COUNT\(\*\)::BIGINT AS n FROM \(/.test(text)) {
      return { rows: [{ n: String(opts.rawPastGraceCount ?? 0) }] };
    }
    return { rows: [] };
  });
  return { q, calls };
}

describe('assessCurrentRetentionStall (#886)', () => {
  it('is unmeasured (not stalled) when node_metrics_hourly is unreachable', async () => {
    const { q } = fakeQuery({ throwOnBucketQuery: true });
    const status = await assessCurrentRetentionStall(q as never, cfg as MetricRetentionConfig, DEFAULT_STALL_CONFIG, NOW);
    expect(status.measured).toBe(false);
    expect(status.unmeasuredReason).toMatch(/node_metrics_hourly/);
    expect(status.stalled).toBe(false);
  });

  it('reads the real newest bucket and reports a measured, non-stalled result at steady state', async () => {
    const { q } = fakeQuery({
      newestBucketIso: new Date(NOW - cfg.rollupAfterHours * HOUR_MS).toISOString(),
      hasRawBacklog: true,
      rawPastGraceCount: 0,
    });
    const status = await assessCurrentRetentionStall(q as never, cfg as MetricRetentionConfig, DEFAULT_STALL_CONFIG, NOW);
    expect(status.measured).toBe(true);
    expect(status.stalled).toBe(false);
  });

  it('reads a stalled state when the newest bucket is far behind', async () => {
    const allowed = cfg.rollupAfterHours + DEFAULT_STALL_CONFIG.rollupStallGraceHours;
    const { q } = fakeQuery({
      newestBucketIso: new Date(NOW - (allowed + 48) * HOUR_MS).toISOString(),
      hasRawBacklog: true,
      rawPastGraceCount: 0,
    });
    const status = await assessCurrentRetentionStall(q as never, cfg as MetricRetentionConfig, DEFAULT_STALL_CONFIG, NOW);
    expect(status.measured).toBe(true);
    expect(status.stalled).toBe(true);
  });
});

// =============================================================================
// checkMetricRetentionStall — the acceptance-criteria alert
// =============================================================================

function fakeAlertingQuery(opts: {
  newestBucketIso?: string | null;
  hasRawBacklog?: boolean;
  rawPastGraceCount?: number;
  insertReturnsRow?: boolean; // simulates ON CONFLICT ... DO NOTHING already having an active row
}) {
  const inserts: Array<{ text: string; params?: unknown[] }> = [];
  const updates: Array<{ text: string; params?: unknown[] }> = [];
  const q = vi.fn(async (text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number }> => {
    if (/MAX\(bucket\) AS newest/.test(text)) return { rows: [{ newest: opts.newestBucketIso ?? null }] };
    if (/AS has_backlog/.test(text)) return { rows: [{ has_backlog: opts.hasRawBacklog ?? false }] };
    if (/COUNT\(\*\)::BIGINT AS n FROM \(/.test(text)) return { rows: [{ n: String(opts.rawPastGraceCount ?? 0) }] };
    if (/INSERT INTO skynet\.alerts/.test(text)) {
      inserts.push({ text, params });
      return { rows: opts.insertReturnsRow === false ? [] : [{ id: 1 }] };
    }
    if (/UPDATE skynet\.alerts/.test(text)) {
      updates.push({ text, params });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [] };
  });
  return { q, inserts, updates };
}

describe('checkMetricRetentionStall (#886 acceptance criteria: "alert if it stalls")', () => {
  it('does NOT fire an alert at steady state', async () => {
    const { q, inserts, updates } = fakeAlertingQuery({
      newestBucketIso: new Date(NOW - cfg.rollupAfterHours * HOUR_MS).toISOString(),
      hasRawBacklog: true,
      rawPastGraceCount: 0,
    });
    const result = await checkMetricRetentionStall(q as never, cfg as MetricRetentionConfig, DEFAULT_STALL_CONFIG, NOW);

    expect(result.stalled).toBe(false);
    expect(result.alerted).toBe(false);
    expect(inserts).toHaveLength(0);
    // Steady state still resolves any stale alert left over from a prior incident.
    expect(updates).toHaveLength(1);
  });

  it('DOES fire an alert once the rollup lag exceeds the allowed threshold', async () => {
    const allowed = cfg.rollupAfterHours + DEFAULT_STALL_CONFIG.rollupStallGraceHours;
    const { q, inserts } = fakeAlertingQuery({
      // Mirrors the #886 incident shape: lag has grown well past what a single missed sweep explains.
      newestBucketIso: new Date(NOW - (allowed + 96) * HOUR_MS).toISOString(),
      hasRawBacklog: true,
      rawPastGraceCount: 0,
    });
    const result = await checkMetricRetentionStall(q as never, cfg as MetricRetentionConfig, DEFAULT_STALL_CONFIG, NOW);

    expect(result.stalled).toBe(true);
    expect(result.alerted).toBe(true);
    expect(inserts).toHaveLength(1);
    const [insert] = inserts;
    expect(insert!.text).toContain('metric_retention_stall');
    expect(insert!.text).toMatch(/ON CONFLICT \(fingerprint\) WHERE status = 'active'/);
    expect(insert!.params).toContain('metric-retention-stall');
  });

  it('also fires when raw rows survive well past the prune boundary, even if the rollup itself is current', async () => {
    const { q, inserts } = fakeAlertingQuery({
      newestBucketIso: new Date(NOW - cfg.rollupAfterHours * HOUR_MS).toISOString(),
      hasRawBacklog: true,
      rawPastGraceCount: 500_000,
    });
    const result = await checkMetricRetentionStall(q as never, cfg as MetricRetentionConfig, DEFAULT_STALL_CONFIG, NOW);
    expect(result.stalled).toBe(true);
    expect(result.alerted).toBe(true);
    expect(inserts).toHaveLength(1);
  });

  it('does not report a duplicate alert as newly-alerted when one is already active (DO NOTHING)', async () => {
    const allowed = cfg.rollupAfterHours + DEFAULT_STALL_CONFIG.rollupStallGraceHours;
    const { q } = fakeAlertingQuery({
      newestBucketIso: new Date(NOW - (allowed + 96) * HOUR_MS).toISOString(),
      hasRawBacklog: true,
      rawPastGraceCount: 0,
      insertReturnsRow: false, // ON CONFLICT DO NOTHING: no row returned
    });
    const result = await checkMetricRetentionStall(q as never, cfg as MetricRetentionConfig, DEFAULT_STALL_CONFIG, NOW);
    expect(result.stalled).toBe(true);
    expect(result.alerted).toBe(false);
  });

  it('resolves rather than alerts when the lifecycle cannot be measured', async () => {
    const q = vi.fn(async (text: string): Promise<{ rows: any[]; rowCount?: number }> => {
      if (/MAX\(bucket\) AS newest/.test(text)) throw new Error('relation does not exist');
      if (/UPDATE skynet\.alerts/.test(text)) return { rows: [], rowCount: 0 };
      return { rows: [] };
    });
    const result = await checkMetricRetentionStall(q as never, cfg as MetricRetentionConfig, DEFAULT_STALL_CONFIG, NOW);
    expect(result.measured).toBe(false);
    expect(result.alerted).toBe(false);
  });
});

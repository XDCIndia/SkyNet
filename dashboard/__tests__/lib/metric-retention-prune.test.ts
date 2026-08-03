import { describe, it, expect, vi } from 'vitest';
import { runRawPrunePass } from '@/lib/metric-retention';

/**
 * #881 — raw samples were never pruned.
 *
 * `rawHotBoundaryMs` was computed in `retentionConfigFromEnv()` and then used by
 * nothing: no code path anywhere deleted from `skynet.node_metrics`. The only raw
 * DELETE in the repo lives in an unscheduled maintenance route, so
 * METRICS_RAW_HOT_RETENTION_DAYS was dead config and the table grew monotonically
 * (34.4M rows at ~4.46M/day when this was written). That growth is what pushed
 * the rollup function and two API endpoints past the 30s statement timeout.
 *
 * The property that matters most here is the clamp: pruning must never outrun the
 * rollup, because deleting raw detail that was never aggregated is irreversible.
 */
const cfg = { rawHotRetentionDays: 7, rollupAfterHours: 2, rollupHotRetentionDays: 90 } as never;

function queryStub(maxBucket: string | null, deletePerBatch: number[]) {
  const deletes: unknown[][] = [];
  let i = 0;
  const q = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('MAX(bucket)')) return { rows: [{ max_bucket: maxBucket }], rowCount: 1 };
    deletes.push(params ?? []);
    const n = deletePerBatch[i] ?? 0;
    i += 1;
    return { rows: [], rowCount: n };
  });
  return { q, deletes };
}

describe('#881 raw prune', () => {
  it('refuses to prune when nothing has been rolled up yet', async () => {
    const { q, deletes } = queryStub(null, [999]);
    const r = await runRawPrunePass(q as never, cfg);
    expect(r.deleted).toBe(0);
    // The guard must short-circuit BEFORE issuing any DELETE at all.
    expect(deletes.length).toBe(0);
  });

  it('clamps the boundary to the rollup frontier when the rollup is behind', async () => {
    // Frontier 60 days old, retention boundary 7 days: the clamp must win, so the
    // DELETE is issued with the frontier date, not the (much newer) boundary.
    const frontier = new Date(Date.now() - 60 * 86_400_000).toISOString();
    const { q, deletes } = queryStub(frontier, [0]);
    const r = await runRawPrunePass(q as never, cfg);
    expect(deletes.length).toBe(1);
    const usedBoundary = new Date(String(deletes[0]![0])).getTime();
    expect(usedBoundary).toBeLessThanOrEqual(new Date(frontier).getTime());
    expect(r.boundary).toBe(new Date(frontier).toISOString());
  });

  it('uses the retention boundary when the rollup is ahead of it', async () => {
    const frontier = new Date(Date.now() - 3_600_000).toISOString();
    const { q, deletes } = queryStub(frontier, [10]);
    await runRawPrunePass(q as never, cfg);
    const usedMs = new Date(String(deletes[0]![0])).getTime();
    const sevenDaysAgo = Date.now() - 7 * 86_400_000;
    // Within a minute of the 7-day boundary, i.e. the boundary won, not the frontier.
    expect(Math.abs(usedMs - sevenDaysAgo)).toBeLessThan(60_000);
  });

  it('batches rather than issuing one unbounded DELETE, and reports being capped', async () => {
    // Every batch returns a full page, so the cap — not exhaustion — stops it.
    const frontier = new Date(Date.now() - 3_600_000).toISOString();
    const { q, deletes } = queryStub(frontier, Array(50).fill(50_000));
    const r = await runRawPrunePass(q as never, cfg);
    expect(r.capped).toBe(true);
    expect(deletes.length).toBeLessThanOrEqual(20);
    expect(r.deleted).toBe(deletes.length * 50_000);
    // Each DELETE must carry a LIMIT parameter — an unqualified delete over
    // millions of rows would exceed the statement timeout and roll back.
    expect(deletes[0]![1]).toBe(50_000);
  });

  it('stops early and reports not-capped once a batch comes back short', async () => {
    const frontier = new Date(Date.now() - 3_600_000).toISOString();
    const { q, deletes } = queryStub(frontier, [50_000, 1_234]);
    const r = await runRawPrunePass(q as never, cfg);
    expect(r.capped).toBe(false);
    expect(r.batches).toBe(2);
    expect(r.deleted).toBe(51_234);
    expect(deletes.length).toBe(2);
  });
});

import { describe, it, expect, vi } from 'vitest';
import {
  aggregateClientDiversity,
  findSuperminorityRisk,
  SUPERMINORITY_THRESHOLD_PCT,
  type ClientDiversityEntry,
} from '@/lib/clients';
import {
  ALL_NETWORKS_CHAIN_ID,
  buildDiversityTrend,
  fetchDiversityTrend,
  recordDiversitySnapshot,
  type DiversitySnapshotRow,
} from '@/lib/client-diversity-history';

function entriesOf(clientType: string, count: number): ClientDiversityEntry[] {
  return Array.from({ length: count }, () => ({ clientType, clientVersion: null }));
}

// ─────────────────────────────────────────────────────────────
// Share math — aggregateClientDiversity
// ─────────────────────────────────────────────────────────────

describe('aggregateClientDiversity share math', () => {
  it('computes exact shares for a clean split', () => {
    const groups = aggregateClientDiversity([
      ...entriesOf('geth', 3),
      ...entriesOf('besu', 1),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ key: 'geth', count: 3, pct: 75 });
    expect(groups[1]).toMatchObject({ key: 'besu', count: 1, pct: 25 });
  });

  it('rounds shares to one decimal (1/3 fleet)', () => {
    const groups = aggregateClientDiversity([
      ...entriesOf('geth', 1),
      ...entriesOf('besu', 1),
      ...entriesOf('erigon', 1),
    ]);
    for (const g of groups) expect(g.pct).toBe(33.3);
  });

  it('sorts groups by count descending', () => {
    const groups = aggregateClientDiversity([
      ...entriesOf('besu', 1),
      ...entriesOf('geth', 5),
      ...entriesOf('erigon', 2),
    ]);
    expect(groups.map(g => g.key)).toEqual(['geth', 'erigon', 'besu']);
  });

  it('returns an empty array (no NaN pcts) for an empty fleet', () => {
    expect(aggregateClientDiversity([])).toEqual([]);
  });

  it('shares sum to ~100 across the fleet', () => {
    const groups = aggregateClientDiversity([
      ...entriesOf('geth', 7),
      ...entriesOf('besu', 3),
      ...entriesOf('erigon', 2),
      ...entriesOf('reth', 1),
    ]);
    const sum = groups.reduce((s, g) => s + g.pct, 0);
    expect(sum).toBeGreaterThanOrEqual(99.9);
    expect(sum).toBeLessThanOrEqual(100.1);
  });
});

// ─────────────────────────────────────────────────────────────
// Concentration math — findSuperminorityRisk (>66%)
// ─────────────────────────────────────────────────────────────

describe('findSuperminorityRisk', () => {
  it('flags a single-client fleet (100%)', () => {
    const groups = aggregateClientDiversity(entriesOf('geth', 10));
    const risk = findSuperminorityRisk(groups);
    expect(risk).toMatchObject({ key: 'geth', name: 'Geth', count: 10, pct: 100 });
  });

  it('flags a >66% dominant client', () => {
    // 67 of 100 → 67%
    const groups = aggregateClientDiversity([
      ...entriesOf('xdc', 67),
      ...entriesOf('besu', 33),
    ]);
    const risk = findSuperminorityRisk(groups);
    expect(risk).not.toBeNull();
    expect(risk!.pct).toBe(67);
    expect(risk!.pct).toBeGreaterThan(SUPERMINORITY_THRESHOLD_PCT);
  });

  it('does NOT flag exactly 66% (risk is strictly greater than the threshold)', () => {
    // 66 of 100 → exactly 66.0
    const groups = aggregateClientDiversity([
      ...entriesOf('xdc', 66),
      ...entriesOf('besu', 34),
    ]);
    expect(groups[0]?.pct).toBe(66);
    expect(findSuperminorityRisk(groups)).toBeNull();
  });

  it('does NOT flag a healthy split', () => {
    const groups = aggregateClientDiversity([
      ...entriesOf('geth', 40),
      ...entriesOf('besu', 35),
      ...entriesOf('erigon', 25),
    ]);
    expect(findSuperminorityRisk(groups)).toBeNull();
  });

  it('returns null for an empty fleet', () => {
    expect(findSuperminorityRisk([])).toBeNull();
  });

  it('honors a custom threshold', () => {
    const groups = aggregateClientDiversity([
      ...entriesOf('geth', 60),
      ...entriesOf('besu', 40),
    ]);
    expect(findSuperminorityRisk(groups, 50)).toMatchObject({ key: 'geth', pct: 60 });
    expect(findSuperminorityRisk(groups, 70)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────
// Trend pivot — buildDiversityTrend
// ─────────────────────────────────────────────────────────────

describe('buildDiversityTrend', () => {
  const rows: DiversitySnapshotRow[] = [
    // pg returns DATE as a JS Date and NUMERIC as string — cover both shapes.
    { snapshot_date: new Date('2026-07-24T00:00:00Z'), chain_id: -1, client_key: 'geth', client_name: 'Geth', node_count: '8', share_pct: '80.0' },
    { snapshot_date: '2026-07-24', chain_id: -1, client_key: 'besu', client_name: 'Besu', node_count: 2, share_pct: 20 },
    { snapshot_date: '2026-07-25', chain_id: -1, client_key: 'geth', client_name: 'Geth', node_count: 7, share_pct: 70 },
    { snapshot_date: '2026-07-25', chain_id: -1, client_key: 'besu', client_name: 'Besu', node_count: 3, share_pct: 30 },
    { snapshot_date: 'not-a-date', chain_id: -1, client_key: 'ghost', client_name: 'Ghost', node_count: 1, share_pct: 100 },
  ];

  it('pivots rows into one series per client, points ascending by date', () => {
    const trend = buildDiversityTrend(rows);
    const geth = trend.find(s => s.key === 'geth')!;
    expect(geth.points.map(p => p.date)).toEqual(['2026-07-24', '2026-07-25']);
    expect(geth.points.map(p => p.pct)).toEqual([80, 70]);
    expect(geth.points.map(p => p.count)).toEqual([8, 7]);
  });

  it('orders series by latest share descending', () => {
    const trend = buildDiversityTrend(rows);
    expect(trend.map(s => s.key)).toEqual(['geth', 'besu']);
  });

  it('drops rows with unparseable dates', () => {
    const trend = buildDiversityTrend(rows);
    expect(trend.find(s => s.key === 'ghost')).toBeUndefined();
  });

  it('returns [] for no rows', () => {
    expect(buildDiversityTrend([])).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────
// Snapshot recording + trend fetch against a mock query fn
// ─────────────────────────────────────────────────────────────

describe('recordDiversitySnapshot', () => {
  it('upserts one row per client with the parsed share math', async () => {
    const calls: Array<{ text: string; params: unknown[] }> = [];
    const queryFn = vi.fn(async (text: string, params?: unknown[]) => {
      calls.push({ text, params: params ?? [] });
      return { rows: [] };
    });

    const ok = await recordDiversitySnapshot(queryFn, [
      ...entriesOf('geth', 3),
      ...entriesOf('besu', 1),
    ]);

    expect(ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.text).toContain('INSERT INTO skynet.client_diversity_snapshots');
    expect(calls[0]?.text).toContain('ON CONFLICT (snapshot_date, chain_id, client_key)');
    expect(calls[0]?.params).toEqual([ALL_NETWORKS_CHAIN_ID, 'geth', 'Geth', 3, 75]);
    expect(calls[1]?.params).toEqual([ALL_NETWORKS_CHAIN_ID, 'besu', 'Besu', 1, 25]);
  });

  it('passes the chain scope through', async () => {
    const queryFn = vi.fn(async (_text: string, _params?: unknown[]) => ({ rows: [] }));
    await recordDiversitySnapshot(queryFn, entriesOf('geth', 2), 51);
    expect(queryFn.mock.calls[0]?.[1]).toEqual([51, 'geth', 'Geth', 2, 100]);
  });

  it('records nothing for an empty fleet', async () => {
    const queryFn = vi.fn(async () => ({ rows: [] }));
    expect(await recordDiversitySnapshot(queryFn, [])).toBe(false);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('returns false when the snapshots table is missing (42P01)', async () => {
    const queryFn = vi.fn(async () => {
      const err = new Error('relation "skynet.client_diversity_snapshots" does not exist') as Error & { code?: string };
      err.code = '42P01';
      throw err;
    });
    expect(await recordDiversitySnapshot(queryFn, entriesOf('geth', 1))).toBe(false);
  });

  it('rethrows unexpected DB errors', async () => {
    const queryFn = vi.fn(async () => {
      throw new Error('connection reset');
    });
    await expect(recordDiversitySnapshot(queryFn, entriesOf('geth', 1))).rejects.toThrow('connection reset');
  });
});

describe('fetchDiversityTrend', () => {
  it('queries the requested scope and window and pivots the rows', async () => {
    const queryFn = vi.fn(async (_text: string, _params?: unknown[]) => ({
      rows: [
        { snapshot_date: '2026-07-25', chain_id: 50, client_key: 'geth', client_name: 'Geth', node_count: 9, share_pct: 90 },
        { snapshot_date: '2026-07-25', chain_id: 50, client_key: 'besu', client_name: 'Besu', node_count: 1, share_pct: 10 },
      ],
    }));
    const trend = await fetchDiversityTrend(queryFn, 30, 50);
    expect(queryFn.mock.calls[0]?.[1]).toEqual([50, 30]);
    expect(trend.map(s => s.key)).toEqual(['geth', 'besu']);
  });

  it('returns [] when the snapshots table is missing', async () => {
    const queryFn = vi.fn(async () => {
      const err = new Error('relation "skynet.client_diversity_snapshots" does not exist') as Error & { code?: string };
      err.code = '42P01';
      throw err;
    });
    expect(await fetchDiversityTrend(queryFn, 90)).toEqual([]);
  });
});

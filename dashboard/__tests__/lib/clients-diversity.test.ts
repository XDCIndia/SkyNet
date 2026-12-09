import { describe, it, expect, vi } from 'vitest';
import {
  aggregateClientDiversity,
  clientAccentColor,
  computeClientCoverage,
  findSuperminorityRisk,
  KNOWN_CLIENT_KEYS,
  parseClient,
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

// ─────────────────────────────────────────────────────────────
// Per-network client coverage (#909) — computeClientCoverage
// ─────────────────────────────────────────────────────────────

describe('computeClientCoverage', () => {
  it('counts present clients correctly, with a measured value', () => {
    const chain = aggregateClientDiversity([...entriesOf('geth', 8), ...entriesOf('erigon', 1)]);
    const fleet = chain; // this chain IS the whole fleet in this scenario
    const coverage = computeClientCoverage(chain, fleet);

    const geth = coverage.find(c => c.key === 'geth')!;
    expect(geth.state).toBe('present');
    expect(geth.presence).toEqual({ measured: true, value: { count: 8, pct: 88.9 } });

    const erigon = coverage.find(c => c.key === 'erigon')!;
    expect(erigon.state).toBe('present');
    expect(erigon.presence).toEqual({ measured: true, value: { count: 1, pct: 11.1 } });
  });

  it('distinguishes "absent here, present elsewhere" from "absent everywhere"', () => {
    // The issue's own worked example: chain 20931 has erigon + geth; nethermind
    // and reth run elsewhere in the fleet; besu runs nowhere at all.
    const chain20931 = aggregateClientDiversity([...entriesOf('erigon', 1), ...entriesOf('geth', 8)]);
    const fleet = aggregateClientDiversity([
      ...entriesOf('erigon', 5),
      ...entriesOf('geth', 20),
      ...entriesOf('nethermind', 4),
      ...entriesOf('reth', 3),
      // no besu anywhere
    ]);

    const coverage = computeClientCoverage(chain20931, fleet);
    const byKey = Object.fromEntries(coverage.map(c => [c.key, c]));

    expect(byKey.erigon?.state).toBe('present');
    expect(byKey.geth?.state).toBe('present');
    expect(byKey.nethermind?.state).toBe('absent-elsewhere');
    expect(byKey.reth?.state).toBe('absent-elsewhere');
    expect(byKey.besu?.state).toBe('absent-fleet');

    // The two absent states must read differently — never collapsed into one bucket.
    expect(byKey.nethermind?.presence.measured).toBe(false);
    expect(byKey.besu?.presence.measured).toBe(false);
    if (!byKey.nethermind!.presence.measured && !byKey.besu!.presence.measured) {
      expect(byKey.nethermind!.presence.reason).not.toEqual(byKey.besu!.presence.reason);
      expect(byKey.nethermind!.presence.reason).toMatch(/not yet syncing here/i);
      expect(byKey.besu!.presence.reason).toMatch(/not deployed/i);
    }
  });

  it('never fabricates a count/pct for an absent client — presence is unmeasured, not zero', () => {
    const chain = aggregateClientDiversity(entriesOf('geth', 5));
    const fleet = aggregateClientDiversity([...entriesOf('geth', 5), ...entriesOf('besu', 2)]);
    const coverage = computeClientCoverage(chain, fleet);

    const besu = coverage.find(c => c.key === 'besu')!;
    expect(besu.state).toBe('absent-elsewhere');
    expect(besu.presence.measured).toBe(false);
    // The discriminated union must not expose count/pct at all on this branch.
    expect(besu.presence).not.toHaveProperty('value.count');
    expect((besu.presence as { value: null }).value).toBeNull();
    expect(typeof (besu.presence as { reason: string }).reason).toBe('string');
    expect((besu.presence as { reason: string }).reason.length).toBeGreaterThan(0);
  });

  it('renders a novel client_type present on the chain even though it is not in KNOWN_CLIENT_KEYS', () => {
    const chain = aggregateClientDiversity([...entriesOf('geth', 3), ...entriesOf('quantumclient', 2)]);
    const fleet = chain;
    const coverage = computeClientCoverage(chain, fleet);

    expect(KNOWN_CLIENT_KEYS).not.toContain('quantumclient');
    const novel = coverage.find(c => c.key === 'quantumclient')!;
    expect(novel).toBeDefined();
    expect(novel.state).toBe('present');
    expect(novel.presence).toEqual({ measured: true, value: { count: 2, pct: 40 } });
  });

  it('works for a single-client chain without special-casing', () => {
    const chain919191 = aggregateClientDiversity(entriesOf('geth', 5));
    const fleet = aggregateClientDiversity([
      ...entriesOf('geth', 20),
      ...entriesOf('erigon', 5),
      ...entriesOf('nethermind', 4),
      ...entriesOf('reth', 3),
      ...entriesOf('besu', 5),
    ]);
    const coverage = computeClientCoverage(chain919191, fleet);
    const byKey = Object.fromEntries(coverage.map(c => [c.key, c]));

    expect(byKey.geth?.state).toBe('present');
    for (const key of ['erigon', 'nethermind', 'reth', 'besu']) {
      expect(byKey[key]?.state).toBe('absent-elsewhere');
      expect(byKey[key]?.presence.measured).toBe(false);
    }
  });

  it('degenerates correctly for an all-networks scope: absent-elsewhere never fires', () => {
    // When chainGroups IS the fleet (the "All networks" view), there is no
    // "elsewhere" left — every known-but-missing client must be absent-fleet.
    const all = aggregateClientDiversity([...entriesOf('geth', 10), ...entriesOf('erigon', 2)]);
    const coverage = computeClientCoverage(all, all);
    const missing = coverage.filter(c => c.state !== 'present');
    expect(missing.length).toBeGreaterThan(0);
    for (const m of missing) expect(m.state).toBe('absent-fleet');
  });

  it('a client whose only node went stale counts as absent, consistently with #878', () => {
    // Staleness filtering happens upstream (lib/stats-payload.ts's 15-minute
    // filter): a stale node is simply never in the entries handed to
    // aggregateClientDiversity(). Simulate that here — besu had a node once,
    // but it is not in either the chain or fleet entries anymore.
    const chain = aggregateClientDiversity(entriesOf('geth', 4));
    const fleet = aggregateClientDiversity(entriesOf('geth', 4)); // besu's only node went stale fleet-wide too
    const coverage = computeClientCoverage(chain, fleet);
    const besu = coverage.find(c => c.key === 'besu')!;
    expect(besu.state).toBe('absent-fleet');
    expect(besu.presence.measured).toBe(false);
  });

  it('sorts present clients by count descending, then absent-elsewhere, then absent-fleet', () => {
    const chain = aggregateClientDiversity([...entriesOf('geth', 2), ...entriesOf('erigon', 9)]);
    const fleet = aggregateClientDiversity([
      ...entriesOf('geth', 2),
      ...entriesOf('erigon', 9),
      ...entriesOf('nethermind', 1),
    ]);
    const coverage = computeClientCoverage(chain, fleet);
    const states = coverage.map(c => c.state);
    // present entries (sorted by count desc) precede absent-elsewhere, which
    // precedes absent-fleet.
    const firstNonPresent = states.findIndex(s => s !== 'present');
    expect(states.slice(0, firstNonPresent)).toEqual(
      states.slice(0, firstNonPresent).slice().sort((a, b) => (a === 'present' ? -1 : 1))
    );
    expect(coverage[0]?.key).toBe('erigon'); // 9 nodes > geth's 2
    expect(coverage.findIndex(c => c.key === 'nethermind')).toBeGreaterThan(
      coverage.findIndex(c => c.key === 'geth')
    );
  });

  // ─────────────────────────────────────────────────────────────
  // #913 phase 4 — xOne joins KNOWN_CLIENT_KEYS; classic 'xdc' stays out.
  // Prompted by /stats?net=747: xOne was already correctly identified by
  // parseClient() wherever observed, but could never be shown as "not yet
  // deployed" on a chain lacking it because KNOWN_CLIENT_KEYS omitted it.
  // ─────────────────────────────────────────────────────────────

  it('xOne renders absent-elsewhere on a 747-shaped chain (production: geth 3 / classic xdc 5 / erigon 1 / reth 1, no xOne there but xOne runs on 5151/20931/34093)', () => {
    const chain747 = aggregateClientDiversity([
      ...entriesOf('geth', 3),
      ...entriesOf('xdc', 5),
      ...entriesOf('erigon', 1),
      ...entriesOf('reth', 1),
    ]);
    const fleet = aggregateClientDiversity([
      ...entriesOf('geth', 20),
      ...entriesOf('xdc', 30),
      ...entriesOf('erigon', 5),
      ...entriesOf('reth', 5),
      ...entriesOf('xone', 4), // present elsewhere: 5151 (1) + 20931 (1) + 34093 (2)
    ]);
    const coverage = computeClientCoverage(chain747, fleet);
    const byKey = Object.fromEntries(coverage.map(c => [c.key, c]));

    expect(byKey.xone?.state).toBe('absent-elsewhere');
    expect(byKey.xone?.presence.measured).toBe(false);
    if (byKey.xone && !byKey.xone.presence.measured) {
      expect(byKey.xone.presence.reason).toMatch(/not yet syncing here/i);
    }
    // besu and nethermind were already absent-fleet before this change —
    // still true afterward (nobody added a besu/nethermind node anywhere).
    expect(byKey.besu?.state).toBe('absent-fleet');
    expect(byKey.nethermind?.state).toBe('absent-fleet');
  });

  it('xOne renders present on a 34093-shaped chain (production: 2 xOne nodes observed there)', () => {
    const chain34093 = aggregateClientDiversity([
      ...entriesOf('geth', 5),
      ...entriesOf('erigon', 5),
      ...entriesOf('reth', 3),
      ...entriesOf('nethermind', 2),
      ...entriesOf('besu', 1),
      ...entriesOf('xone', 2),
    ]);
    const coverage = computeClientCoverage(chain34093, chain34093);
    const xone = coverage.find(c => c.key === 'xone')!;

    expect(xone.state).toBe('present');
    expect(xone.presence.measured).toBe(true);
    if (xone.presence.measured) {
      expect(xone.presence.value.count).toBe(2);
    }
  });

  it('guard: classic xdc is never treated as an expected client — a chain without it must not list it as absent at all', () => {
    // xdc classic is observed on 8+ live chains (including mainnet/Apothem,
    // which are migrating OFF it, not failing to deploy it) but is
    // deliberately excluded from KNOWN_CLIENT_KEYS (see its doc comment in
    // lib/clients.ts) — including it would render "XDC — not yet deployed"
    // on chains that are actively retiring it, which would be false.
    const chain = aggregateClientDiversity(entriesOf('geth', 5)); // no xdc node on THIS chain
    const fleet = aggregateClientDiversity([...entriesOf('geth', 5), ...entriesOf('xdc', 20)]); // xdc runs elsewhere in the fleet
    const coverage = computeClientCoverage(chain, fleet);

    expect(KNOWN_CLIENT_KEYS).not.toContain('xdc');
    expect(coverage.find(c => c.key === 'xdc')).toBeUndefined();
  });

  it('xOne is a known client key with a stable, non-hardcoded accent color', () => {
    expect(KNOWN_CLIENT_KEYS).toContain('xone');
    expect(clientAccentColor('xone')).toMatch(/^var\(--[a-z0-9-]+\)$/);
  });
});

describe('xone-rs (Rust xOne) vs xone (xOneGo) identity', () => {
  const rust = 'xOne/v0.1.0-46e87696-12112026/linux-x86_64/rustc1.94.0';
  const go = 'xOne/v1.4.2-c131cc8f-10112026/linux-amd64/go1.25.0';

  it('splits the shared "xOne/" version prefix on the runtime token', () => {
    expect(parseClient(rust).key).toBe('xone-rs');
    expect(parseClient(rust, 'geth').key).toBe('xone-rs'); // ethstats catch-all yields
    expect(parseClient(go).key).toBe('xone');
    expect(parseClient(go, 'geth').key).toBe('xone');
    expect(parseClient(rust).version).toBe('v0.1.0-46e87696-12112026');
  });

  it('accepts an explicit client_type and keeps xone unchanged', () => {
    expect(parseClient(null, 'xone-rs').key).toBe('xone-rs');
    expect(parseClient(null, 'xone').key).toBe('xone');
    expect(parseClient(null, 'xone').name).toBe('xOne');
  });

  it('is a known client with its own accent', () => {
    expect(KNOWN_CLIENT_KEYS).toContain('xone-rs');
    expect(clientAccentColor('xone-rs')).not.toBe(clientAccentColor('xone'));
  });
});

describe('xone-ts (TypeScript xOne) identity', () => {
  const ts = 'xOneTS/v0.1.0-7769e7ec-12112026/linux-x86_64/bun1.4.0';

  it('maps the xOneTS version prefix and client_type to xone-ts', () => {
    expect(parseClient(ts).key).toBe('xone-ts');
    expect(parseClient(ts, 'geth').key).toBe('xone-ts'); // ethstats catch-all yields
    expect(parseClient(ts).version).toBe('v0.1.0-7769e7ec-12112026');
    expect(parseClient(null, 'xone-ts').key).toBe('xone-ts');
    expect(parseClient(ts).name).toBe('xOne (TS)');
  });

  it('is a known client with its own accent', () => {
    expect(KNOWN_CLIENT_KEYS).toContain('xone-ts');
    expect(clientAccentColor('xone-ts')).not.toBe(clientAccentColor('xone-rs'));
  });
});

describe('xone-c (C++ xOne) and xone-py (Python xOne) identity', () => {
  const c = 'xOneC/v0.1.0-3331a4fb-13112026/linux-x86_64/clang22.1.8';
  const py = 'xOnePy/v0.1.0-c9507642-13112026/linux-x86_64/cpython3.13.12';

  it('maps the version prefix and client_type to xone-c', () => {
    expect(parseClient(c).key).toBe('xone-c');
    expect(parseClient(c, 'geth').key).toBe('xone-c'); // ethstats catch-all yields
    expect(parseClient(c).version).toBe('v0.1.0-3331a4fb-13112026');
    expect(parseClient(null, 'xone-c').key).toBe('xone-c');
    expect(parseClient(c).name).toBe('xOne (C++)');
  });

  it('maps the version prefix and client_type to xone-py', () => {
    expect(parseClient(py).key).toBe('xone-py');
    expect(parseClient(py, 'geth').key).toBe('xone-py');
    expect(parseClient(py).version).toBe('v0.1.0-c9507642-13112026');
    expect(parseClient(null, 'xone-py').key).toBe('xone-py');
    expect(parseClient(py).name).toBe('xOne (Py)');
  });

  it('are known clients with distinct accents', () => {
    expect(KNOWN_CLIENT_KEYS).toContain('xone-c');
    expect(KNOWN_CLIENT_KEYS).toContain('xone-py');
    const accents = ['xone', 'xone-rs', 'xone-ts', 'xone-c', 'xone-py'].map(clientAccentColor);
    expect(new Set(accents).size).toBe(5);
  });
});

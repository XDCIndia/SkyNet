import { describe, it, expect } from 'vitest';
import {
  buildClientChainMatrix,
  findSingleInstanceEverywhere,
  buildChainClientStrip,
  type ClientChainMatrixEntry,
} from '@/lib/client-chain-matrix';
import { KNOWN_CLIENT_KEYS } from '@/lib/clients';

function entry(chainId: number, clientType: string): ClientChainMatrixEntry {
  return { chainId, clientType, clientVersion: null };
}

describe('buildClientChainMatrix', () => {
  it('produces one column per chainId, in order, regardless of entry order', () => {
    const entries = [entry(51, 'geth'), entry(50, 'geth')];
    const matrix = buildClientChainMatrix(entries, [50, 51]);
    expect(matrix.chainIds).toEqual([50, 51]);
    const gethRow = matrix.rows.find((r) => r.key === 'geth')!;
    expect(gethRow.cells.map((c) => c.chainId)).toEqual([50, 51]);
  });

  it('syncTypes: distinct observed sync labels per client row, sorted; empty when none reported', () => {
    const entries: ClientChainMatrixEntry[] = [
      { chainId: 50, clientType: 'geth', clientVersion: null, syncMode: 'snap', stateScheme: 'path' },
      { chainId: 50, clientType: 'geth', clientVersion: null, syncMode: 'snap', stateScheme: 'path' }, // dup -> one entry
      { chainId: 50, clientType: 'geth', clientVersion: null, syncMode: 'full', gcMode: 'archive' },
      { chainId: 50, clientType: 'besu', clientVersion: null }, // no sync flags reported
    ];
    const matrix = buildClientChainMatrix(entries, [50]);
    const geth = matrix.rows.find((r) => r.key === 'geth')!;
    expect(geth.syncTypes).toEqual(['full · archive', 'snap · path']); // deduped + sorted
    const besu = matrix.rows.find((r) => r.key === 'besu')!;
    expect(besu.syncTypes).toEqual([]);
  });

  it('present cell carries the real count/pct, measured', () => {
    const entries = [entry(50, 'geth'), entry(50, 'geth'), entry(50, 'besu')];
    const matrix = buildClientChainMatrix(entries, [50]);
    const geth = matrix.rows.find((r) => r.key === 'geth')!;
    expect(geth.cells[0]!.presence).toMatchObject({ measured: true, value: { count: 2 } });
  });

  it('expected client absent on one chain but present on another reads absent-elsewhere', () => {
    // besu is a KNOWN_CLIENT_KEYS member: present on 50, absent on 51.
    const entries = [entry(50, 'besu'), entry(51, 'geth')];
    const matrix = buildClientChainMatrix(entries, [50, 51]);
    const besu = matrix.rows.find((r) => r.key === 'besu')!;
    const cell51 = besu.cells.find((c) => c.chainId === 51)!;
    expect(cell51.presence.measured).toBe(false);
    expect(cell51.coverageState).toBe('absent-elsewhere');
    if (!cell51.presence.measured) {
      expect(cell51.presence.reason).toMatch(/not yet syncing here/);
    }
  });

  it('expected client absent everywhere reads absent-fleet', () => {
    const entries = [entry(50, 'geth')];
    const matrix = buildClientChainMatrix(entries, [50]);
    const besu = matrix.rows.find((r) => r.key === 'besu')!;
    const besuCell = besu.cells[0]!;
    expect(besuCell.coverageState).toBe('absent-fleet');
    if (!besuCell.presence.measured) {
      expect(besuCell.presence.reason).toMatch(/not deployed on any network/);
    }
  });

  it('#935: classic xdc (observed-only, not in KNOWN_CLIENT_KEYS) reads a measured zero, never a coverage reason, when absent on a chain', () => {
    expect(KNOWN_CLIENT_KEYS).not.toContain('xdc');
    // xdc observed on 51 only; absent on 50 (mainnet-style chain).
    const entries = [entry(50, 'geth'), entry(51, 'xdc')];
    const matrix = buildClientChainMatrix(entries, [50, 51]);
    const xdcRow = matrix.rows.find((r) => r.key === 'xdc')!;
    expect(xdcRow.expected).toBe(false);
    const cell50 = xdcRow.cells.find((c) => c.chainId === 50)!;
    expect(cell50.presence).toEqual({ measured: true, value: { count: 0, pct: 0 } });
    expect(cell50.coverageState).toBeUndefined();
  });

  it('a novel client_type never seen before still gets a row', () => {
    const entries = [entry(50, 'geth'), entry(50, 'zeta')];
    const matrix = buildClientChainMatrix(entries, [50]);
    expect(matrix.rows.some((r) => r.key === 'zeta')).toBe(true);
  });

  it('ignores entries for a chain not in the requested column set', () => {
    const entries = [entry(50, 'geth'), entry(999, 'besu')];
    const matrix = buildClientChainMatrix(entries, [50]);
    expect(matrix.chainIds).toEqual([50]);
    const besu = matrix.rows.find((r) => r.key === 'besu')!;
    // besu never appears in fleetGroups (chain 999 excluded), so it is
    // 'expected' but absent-fleet from this matrix's point of view.
    expect(besu.cells[0]!.coverageState).toBe('absent-fleet');
  });

  it('rows sort expected-first, then by fleet count descending, then name', () => {
    const entries = [
      entry(50, 'geth'), entry(50, 'geth'), entry(50, 'geth'),
      entry(50, 'besu'),
      entry(50, 'xdc'), entry(50, 'xdc'), entry(50, 'xdc'), entry(50, 'xdc'),
    ];
    const matrix = buildClientChainMatrix(entries, [50]);
    const keys = matrix.rows.map((r) => r.key);
    // xdc has the highest count (4) but is not expected, so it must sort
    // after every expected row despite outranking them numerically.
    const gethIdx = keys.indexOf('geth');
    const xdcIdx = keys.indexOf('xdc');
    const besuIdx = keys.indexOf('besu');
    expect(gethIdx).toBeLessThan(xdcIdx);
    expect(besuIdx).toBeLessThan(xdcIdx);
    expect(gethIdx).toBeLessThan(besuIdx); // geth count 3 > besu count 1
  });

  it('degenerate single-chain case: no "elsewhere" left, so absences are never absent-elsewhere', () => {
    const entries = [entry(50, 'geth')];
    const matrix = buildClientChainMatrix(entries, [50]);
    for (const row of matrix.rows) {
      const cell = row.cells[0]!;
      if (row.expected && !cell.presence.measured) {
        expect(cell.coverageState).toBe('absent-fleet');
      }
    }
  });
});

describe('findSingleInstanceEverywhere', () => {
  it('flags an expected client present with exactly 1 node on every chain it appears on', () => {
    const entries = [entry(50, 'geth'), entry(50, 'reth'), entry(51, 'reth'), entry(51, 'geth'), entry(51, 'geth')];
    const matrix = buildClientChainMatrix(entries, [50, 51]);
    const flagged = findSingleInstanceEverywhere(matrix).map((r) => r.key);
    expect(flagged).toEqual(['reth']);
  });

  it('does not flag a client with zero presence anywhere', () => {
    const entries = [entry(50, 'geth')];
    const matrix = buildClientChainMatrix(entries, [50]);
    expect(findSingleInstanceEverywhere(matrix).map((r) => r.key)).not.toContain('besu');
  });

  it('does not flag a client that has 2+ nodes on any one chain', () => {
    const entries = [entry(50, 'reth'), entry(50, 'reth')];
    const matrix = buildClientChainMatrix(entries, [50]);
    expect(findSingleInstanceEverywhere(matrix).map((r) => r.key)).not.toContain('reth');
  });

  it('never flags an observed-only (not expected) row', () => {
    const entries = [entry(50, 'xdc')];
    const matrix = buildClientChainMatrix(entries, [50]);
    expect(findSingleInstanceEverywhere(matrix).map((r) => r.key)).not.toContain('xdc');
  });
});

describe('buildChainClientStrip (#972)', () => {
  it('present clients on the chain are always measured, regardless of fleet context', () => {
    const chainEntries = [entry(34093, 'geth'), entry(34093, 'besu')];
    const strip = buildChainClientStrip(34093, chainEntries, []);
    const besu = strip.entries.find((e) => e.key === 'besu')!;
    expect(besu.presence).toMatchObject({ measured: true, value: { count: 1 } });
  });

  it('reports fleetContextAvailable=false and unknown-elsewhere when fleetEntries never names another chain (the RT-SERVER-2 narrowed-payload case)', () => {
    const chainEntries = [entry(34093, 'geth')];
    // fleetEntries mirrors chainEntries exactly, as it would once the WS
    // payload is narrowed to just this chain — no other chain id anywhere.
    const strip = buildChainClientStrip(34093, chainEntries, [entry(34093, 'geth')]);
    expect(strip.fleetContextAvailable).toBe(false);
    const nethermind = strip.entries.find((e) => e.key === 'nethermind')!;
    expect(nethermind.presence.measured).toBe(false);
    expect(nethermind.coverageState).toBe('unknown-elsewhere');
    if (!nethermind.presence.measured) {
      // Names the actual cause (RT-SERVER-2), never "not available"/"no data".
      expect(nethermind.presence.reason).toMatch(/RT-SERVER-2/);
      expect(nethermind.presence.reason).not.toMatch(/not available|no data/i);
    }
    // Must NOT be silently relabeled as the coverage rule's own absent-fleet
    // claim ("not deployed on any network") — that would be a guess.
    if (!nethermind.presence.measured) {
      expect(nethermind.presence.reason).not.toMatch(/not deployed on any network/);
    }
  });

  it('reports fleetContextAvailable=true and trusts absent-elsewhere/absent-fleet verbatim when fleetEntries carries another chain', () => {
    const chainEntries = [entry(34093, 'geth')];
    const fleetEntries = [entry(34093, 'geth'), entry(51, 'besu')];
    const strip = buildChainClientStrip(34093, chainEntries, fleetEntries);
    expect(strip.fleetContextAvailable).toBe(true);
    const besu = strip.entries.find((e) => e.key === 'besu')!;
    expect(besu.coverageState).toBe('absent-elsewhere');
    const nethermind = strip.entries.find((e) => e.key === 'nethermind')!;
    expect(nethermind.coverageState).toBe('absent-fleet');
  });

  it('#935: classic xdc is present-but-not-expected, never gets an absence judgement', () => {
    const chainEntries = [entry(34093, 'geth'), entry(34093, 'xdc')];
    const strip = buildChainClientStrip(34093, chainEntries, chainEntries);
    const xdc = strip.entries.find((e) => e.key === 'xdc')!;
    expect(xdc.expected).toBe(false);
    expect(xdc.presence.measured).toBe(true);
    // xdc never appears as an absent row at all since it's excluded from
    // KNOWN_CLIENT_KEYS — nothing to assert an absence-state for.
  });

  it('#935/#913: xone stays in the expected set and can read absent', () => {
    expect(KNOWN_CLIENT_KEYS).toContain('xone');
    const chainEntries = [entry(34093, 'geth')];
    const strip = buildChainClientStrip(34093, chainEntries, chainEntries);
    const xone = strip.entries.find((e) => e.key === 'xone')!;
    expect(xone.expected).toBe(true);
    expect(xone.presence.measured).toBe(false);
  });

  it('reproduces the reported chain-34093 shape: nethermind absent, everything else measured', () => {
    const chainEntries = [
      ...Array(9).fill(0).map(() => entry(34093, 'geth')), // XDC family (geth fork + classic collapse to 'geth' here)
      ...Array(2).fill(0).map(() => entry(34093, 'xone')),
      entry(34093, 'besu'),
      entry(34093, 'erigon'),
      entry(34093, 'reth'),
    ];
    const strip = buildChainClientStrip(34093, chainEntries, chainEntries);
    const byKey = Object.fromEntries(strip.entries.map((e) => [e.key, e]));
    expect(byKey.geth!.presence).toMatchObject({ measured: true, value: { count: 9 } });
    expect(byKey.xone!.presence).toMatchObject({ measured: true, value: { count: 2 } });
    expect(byKey.besu!.presence).toMatchObject({ measured: true, value: { count: 1 } });
    expect(byKey.erigon!.presence).toMatchObject({ measured: true, value: { count: 1 } });
    expect(byKey.reth!.presence).toMatchObject({ measured: true, value: { count: 1 } });
    expect(byKey.nethermind!.presence.measured).toBe(false);
  });

  it('a chain with zero counted nodes reads every known client absent (a real fact, not a fabrication)', () => {
    const strip = buildChainClientStrip(34093, [], []);
    // No node observed on the chain and no fleet context: computeClientCoverage
    // still runs (allKeys = knownKeys), so every known client reads absent —
    // that's still real (it means this chain currently has zero counted
    // nodes at all), not a "no entries" special case that needs guarding.
    expect(strip.entries.length).toBe(KNOWN_CLIENT_KEYS.length);
    expect(strip.entries.every((e) => !e.presence.measured)).toBe(true);
  });
});

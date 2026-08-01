import { describe, it, expect } from 'vitest';
import {
  buildClientChainMatrix,
  findSingleInstanceEverywhere,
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

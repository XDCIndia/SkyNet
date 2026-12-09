import { describe, it, expect } from 'vitest';
import { DEFAULT_NODE_TABLE_PREFS, parseNodeTablePrefs, sortWithPins } from '@/lib/node-table-prefs';

describe('parseNodeTablePrefs', () => {
  it('falls back to defaults on null, garbage and non-objects', () => {
    expect(parseNodeTablePrefs(null)).toEqual(DEFAULT_NODE_TABLE_PREFS);
    expect(parseNodeTablePrefs('{not json')).toEqual(DEFAULT_NODE_TABLE_PREFS);
    expect(parseNodeTablePrefs('42')).toEqual(DEFAULT_NODE_TABLE_PREFS);
  });
  it('ignores unknown sort keys and columns, keeps valid values', () => {
    const p = parseNodeTablePrefs(
      JSON.stringify({ pinned: ['a', 3, 'a'], sortKey: 'bogus', sortDir: 'asc', hiddenColumns: ['peers', 'nope'] })
    );
    expect(p).toEqual({ pinned: ['a'], sortKey: 'block', sortDir: 'asc', hiddenColumns: ['peers'] });
  });
});

describe('sortWithPins', () => {
  const n = (name: string, blockNumber: number | null) => ({ name, blockNumber, peers: null, latencyMs: null });
  const nodes = [n('a', 10), n('b', 30), n('c', null), n('d', 20)];
  it('sorts by key with nulls last', () => {
    const r = sortWithPins(nodes, new Set(), (x) => x.name, 'block', 'desc');
    expect(r.map((x) => x.name)).toEqual(['b', 'd', 'a', 'c']);
    const asc = sortWithPins(nodes, new Set(), (x) => x.name, 'block', 'asc');
    expect(asc.map((x) => x.name)).toEqual(['a', 'd', 'b', 'c']);
  });
  it('puts pinned first and ignores unknown pinned ids', () => {
    const r = sortWithPins(nodes, new Set(['a', 'ghost']), (x) => x.name, 'block', 'desc');
    expect(r.map((x) => x.name)).toEqual(['a', 'b', 'd', 'c']);
  });
  it('#1213: rankOf groups ahead of the sort key, after pins', () => {
    // 'd' (rank 0) outranks 'b' (rank 1) despite b's higher block; pinned 'c' still leads.
    const rank = (x: { name: string }) => (x.name === 'd' ? 0 : 1);
    const r = sortWithPins(nodes, new Set(['c']), (x) => x.name, 'block', 'desc', rank);
    expect(r.map((x) => x.name)).toEqual(['c', 'd', 'b', 'a']);
  });
  it('keeps at-tip rows in a stable name order across block advances', () => {
    const tipA = [n('zeta', 1000), n('alpha', 999), n('mid', 1001), n('lag', 900)];
    const tipB = [n('alpha', 1003), n('mid', 1002), n('zeta', 1004), n('lag', 901)];
    const order = (xs: typeof tipA) => sortWithPins(xs, new Set(), (x) => x.name, 'block', 'desc').map((x) => x.name);
    expect(order(tipA)).toEqual(['alpha', 'mid', 'zeta', 'lag']);
    expect(order(tipB)).toEqual(['alpha', 'mid', 'zeta', 'lag']);
  });
  it('computes the tip per chain', () => {
    const c = (name: string, blockNumber: number, chainId: number) => ({ ...n(name, blockNumber), chainId });
    const r = sortWithPins([c('b51', 85_000_000, 51), c('a2040', 600_000, 2040), c('c51', 84_999_999, 51)], new Set(), (x) => x.name, 'block', 'desc');
    expect(r.map((x) => x.name)).toEqual(['b51', 'c51', 'a2040']);
  });
});

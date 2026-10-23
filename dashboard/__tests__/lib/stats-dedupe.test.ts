import { describe, it, expect } from 'vitest';
import { dedupeNodes, type DedupableNode } from '@/lib/stats-dedupe';

const n = (p: Partial<DedupableNode> & { name: string }): DedupableNode => ({
  chainId: 2040,
  coinbase: null,
  active: true,
  blockNumber: 100,
  lastSeen: '2026-10-23T19:06:32Z',
  ...p,
});

// Chain-2040 fixtures measured on skynet.v_stats_nodes, 2026-10-23.
const FE49 = '0xfe49ac7551a0d2228db5ce011a8b349f09c61c8e';
const D907 = '0xd907f86a043754d0137af2ad4893b17b20bd5b49';
const ZERO = '0x0000000000000000000000000000000000000000';

describe('dedupeNodes', () => {
  it('folds an offline renamed entry into the online entry with the same (chain, coinbase)', () => {
    const out = dedupeNodes([
      n({ name: 'xdc01-net2040-modern-929a783b-M6', coinbase: FE49, active: false, blockNumber: 102146, lastSeen: '2026-10-23T17:33:01Z' }),
      n({ name: 'xdc02-net2040-modern-fe49', coinbase: FE49, active: true, blockNumber: 104375 }),
    ]);
    expect(out.map((x) => x.name)).toEqual(['xdc02-net2040-modern-fe49']);
    expect(out[0]!.aliases).toEqual(['xdc01-net2040-modern-929a783b-M6']);
  });

  it('never folds an online node: two live nodes sharing an etherbase both stay', () => {
    const out = dedupeNodes([
      n({ name: 'xdc02-net2040-sync-full', coinbase: D907 }),
      n({ name: 'xdc02-net2040-sync-archive', coinbase: D907 }),
      n({ name: 'xdc02-net2040-snapval-d907', coinbase: D907, active: false, lastSeen: '2026-10-23T17:02:58Z' }),
      n({ name: 'xdc02-net2040-modern-929a783b-M1', coinbase: D907, active: false, lastSeen: '2026-10-23T18:48:49Z' }),
    ]);
    expect(out.map((x) => x.name).sort()).toEqual(['xdc02-net2040-sync-archive', 'xdc02-net2040-sync-full']);
    // Both offline names fold into exactly one survivor (the freshest online), freshest alias first.
    const withAliases = out.filter((x) => x.aliases);
    expect(withAliases).toHaveLength(1);
    expect(withAliases[0]!.aliases).toEqual(['xdc02-net2040-modern-929a783b-M1', 'xdc02-net2040-snapval-d907']);
  });

  it('keeps the freshest offline entry when no online entry exists', () => {
    const out = dedupeNodes([
      n({ name: 'old', coinbase: FE49, active: false, lastSeen: '2026-10-23T09:06:15Z' }),
      n({ name: 'newer', coinbase: FE49, active: false, lastSeen: '2026-10-23T17:33:01Z' }),
    ]);
    expect(out.map((x) => x.name)).toEqual(['newer']);
    expect(out[0]!.aliases).toEqual(['old']);
  });

  it('is case-insensitive on coinbase and scoped per chain', () => {
    const out = dedupeNodes([
      n({ name: 'a', coinbase: FE49.toUpperCase(), active: false }),
      n({ name: 'b', coinbase: FE49 }),
      n({ name: 'c', coinbase: FE49, chainId: 50, active: false }),
    ]);
    expect(out.map((x) => x.name).sort()).toEqual(['b', 'c']);
  });

  it('never merges nodes without a coinbase or with the zero address', () => {
    const out = dedupeNodes([
      n({ name: 'snap', coinbase: null, active: false }),
      n({ name: 'snap2', coinbase: null }),
      n({ name: 'z1', coinbase: ZERO, active: false }),
      n({ name: 'z2', coinbase: ZERO }),
    ]);
    expect(out).toHaveLength(4);
    expect(out.every((x) => !x.aliases)).toBe(true);
  });

  it('breaks lastSeen ties by block height then name, and leaves unrelated rows untouched', () => {
    const out = dedupeNodes([
      n({ name: 'lowblock', coinbase: FE49, active: false, blockNumber: 1, lastSeen: null }),
      n({ name: 'highblock', coinbase: FE49, active: false, blockNumber: 2, lastSeen: null }),
      n({ name: 'other', coinbase: D907 }),
    ]);
    expect(out.map((x) => x.name)).toEqual(['highblock', 'other']);
  });
});

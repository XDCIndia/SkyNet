/**
 * Tests for lib/client-mint-support.ts — the curated net2040 client × node-type
 * minting overlay (mirrors go-ethereum #1946), surfaced on the /old Clients matrix.
 */
import { describe, it, expect } from 'vitest';
import {
  mintNodeType,
  mintStatusFor,
  MINT_SUPPORT_CHAIN_ID,
  MINT_SUPPORT_2040,
} from '@/lib/client-mint-support';

describe('mintNodeType', () => {
  it('maps gcMode=archive to archive regardless of syncMode', () => {
    expect(mintNodeType({ syncMode: 'snap', gcMode: 'archive', stateScheme: 'path' })).toBe('archive');
    expect(mintNodeType({ syncMode: 'full', gcMode: 'archive', stateScheme: 'hash' })).toBe('archive');
  });
  it('maps snap / fast sync modes to their own buckets', () => {
    expect(mintNodeType({ syncMode: 'snap', gcMode: null, stateScheme: 'path' })).toBe('snap');
    expect(mintNodeType({ syncMode: 'fast', gcMode: null, stateScheme: null })).toBe('fast');
  });
  it('folds full / pruned / unreported into the producing "pruned" bucket', () => {
    expect(mintNodeType({ syncMode: 'full', gcMode: null, stateScheme: 'path' })).toBe('pruned');
    expect(mintNodeType({ syncMode: null, gcMode: null, stateScheme: null })).toBe('pruned');
  });
});

describe('mintStatusFor', () => {
  it('is gated to net2040 — undefined on any other chain', () => {
    expect(mintStatusFor(2040, 'geth', 'archive')).toBe('mint');
    expect(mintStatusFor(50, 'geth', 'archive')).toBeUndefined();
    expect(mintStatusFor(null, 'geth', 'archive')).toBeUndefined();
  });
  it('reflects the #1946 snapshot: archive mint 4/6, besu wip, xOne paused', () => {
    for (const c of ['geth', 'reth', 'nethermind', 'erigon']) {
      expect(mintStatusFor(MINT_SUPPORT_CHAIN_ID, c, 'archive')).toBe('mint');
    }
    expect(mintStatusFor(MINT_SUPPORT_CHAIN_ID, 'besu', 'archive')).toBe('wip');
    expect(mintStatusFor(MINT_SUPPORT_CHAIN_ID, 'xone', 'archive')).toBe('paused');
  });
  it('all six clients mint the pruned/full bucket', () => {
    for (const c of Object.keys(MINT_SUPPORT_2040)) {
      expect(mintStatusFor(MINT_SUPPORT_CHAIN_ID, c, 'pruned')).toBe('mint');
    }
  });
  it('returns undefined for an uncatalogued client', () => {
    expect(mintStatusFor(MINT_SUPPORT_CHAIN_ID, 'unknown', 'archive')).toBeUndefined();
  });
});

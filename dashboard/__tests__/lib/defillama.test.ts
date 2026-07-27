/**
 * Unit tests for peer-chain fundamentals ingestion via DefiLlama (issue #678).
 *
 * The peer-set selection and comparables math is pure; the DefiLlama fetch is
 * tested with an injected fetch implementation so no network access is needed.
 */

import { describe, it, expect } from 'vitest';
import {
  collectPeerChainFundamentals,
  fetchChainTvls,
  median,
  normalizeChainName,
  selectPeerFundamentals,
  type ChainTvlRecord,
} from '@/lib/defillama';

describe('normalizeChainName (#678)', () => {
  it('matches case- and whitespace-insensitively', () => {
    expect(normalizeChainName(' BNB Chain ')).toBe('bnb chain');
    expect(normalizeChainName('XDC')).toBe(normalizeChainName('xdc'));
  });
});

describe('median (#678)', () => {
  it('returns the middle value for odd lengths', () => {
    expect(median([5, 1, 3])).toBe(3);
  });

  it('averages the two middle values for even lengths', () => {
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });

  it('returns 0 for an empty list', () => {
    expect(median([])).toBe(0);
  });
});

describe('selectPeerFundamentals (#678)', () => {
  const chains: ChainTvlRecord[] = [
    { chain: 'Ethereum', tvl: 60_000 },
    { chain: 'Solana', tvl: 8_000 },
    { chain: 'XDC', tvl: 30 },
    { chain: 'BNB Chain', tvl: 5_000 },
    { chain: 'Polygon', tvl: 1_000 },
    { chain: 'Bitcoin', tvl: 500 }, // not in the requested peer set
  ];
  const peers = ['XDC', 'Ethereum', 'Solana', 'BNB Chain', 'Polygon', 'Missing Chain'];

  it('keeps only requested chains, ranked by TVL descending', () => {
    const result = selectPeerFundamentals(chains, peers);
    expect(result.map((r) => r.chain)).toEqual([
      'Ethereum',
      'Solana',
      'BNB Chain',
      'Polygon',
      'XDC',
    ]);
    expect(result.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  it('matches peer names case-insensitively', () => {
    const result = selectPeerFundamentals(chains, ['xdc', ' ethereum ']);
    expect(result.map((r) => r.chain)).toEqual(['Ethereum', 'XDC']);
  });

  it('computes share of the combined peer TVL', () => {
    const result = selectPeerFundamentals(chains, peers);
    const total = 60_000 + 8_000 + 5_000 + 1_000 + 30;
    const xdc = result.find((r) => r.chain === 'XDC')!;
    expect(xdc.shareOfPeerTvl).toBeCloseTo(30 / total, 10);
    const sumShares = result.reduce((sum, r) => sum + r.shareOfPeerTvl, 0);
    expect(sumShares).toBeCloseTo(1, 10);
  });

  it('computes TVL vs the median peer', () => {
    const result = selectPeerFundamentals(chains, peers);
    // Median of [60000, 8000, 5000, 1000, 30] is 5000 (BNB Chain).
    const bnb = result.find((r) => r.chain === 'BNB Chain')!;
    const xdc = result.find((r) => r.chain === 'XDC')!;
    expect(bnb.tvlVsMedian).toBeCloseTo(1, 10);
    expect(xdc.tvlVsMedian).toBeCloseTo(30 / 5_000, 10);
  });

  it('dedupes repeated peer names', () => {
    const result = selectPeerFundamentals(chains, ['XDC', 'xdc', 'XDC']);
    expect(result).toHaveLength(1);
  });

  it('returns an empty set when nothing matches', () => {
    expect(selectPeerFundamentals(chains, ['Nope'])).toEqual([]);
  });

  it('handles a zero-TVL peer set without dividing by zero', () => {
    const result = selectPeerFundamentals([{ chain: 'XDC', tvl: 0 }], ['XDC']);
    expect(result[0]!.shareOfPeerTvl).toBe(0);
    expect(result[0]!.tvlVsMedian).toBe(0);
  });
});

describe('fetchChainTvls / collectPeerChainFundamentals (#678)', () => {
  function makeFetch(body: unknown, ok = true): typeof fetch {
    return (async () => ({
      ok,
      status: ok ? 200 : 500,
      statusText: ok ? 'OK' : 'Server Error',
      json: async () => body,
    })) as unknown as typeof fetch;
  }

  it('maps the DefiLlama payload to chain TVL records', async () => {
    const chains = await fetchChainTvls({
      fetchImpl: makeFetch([
        { name: 'Ethereum', tvl: 60_000 },
        { name: 'XDC', tvl: 30 },
        { name: 'NoTvl' }, // dropped: missing numeric tvl
      ]),
    });
    expect(chains).toEqual([
      { chain: 'Ethereum', tvl: 60_000 },
      { chain: 'XDC', tvl: 30 },
    ]);
  });

  it('throws when DefiLlama responds with an error status', async () => {
    await expect(fetchChainTvls({ fetchImpl: makeFetch({}, false) })).rejects.toThrow(
      /DefiLlama \/v2\/chains failed: 500/
    );
  });

  it('throws when the payload is not an array', async () => {
    await expect(fetchChainTvls({ fetchImpl: makeFetch({ error: 'oops' }) })).rejects.toThrow(
      /unexpected payload/
    );
  });

  it('collects comparable fundamentals end to end', async () => {
    const result = await collectPeerChainFundamentals(['XDC', 'Ethereum'], {
      fetchImpl: makeFetch([
        { name: 'Ethereum', tvl: 60_000 },
        { name: 'XDC', tvl: 30 },
        { name: 'Solana', tvl: 8_000 },
      ]),
    });
    expect(result.map((r) => r.chain)).toEqual(['Ethereum', 'XDC']);
    // Median of [60000, 30] is (60000 + 30) / 2.
    const xdc = result.find((r) => r.chain === 'XDC')!;
    expect(xdc.rank).toBe(2);
    expect(xdc.tvlVsMedian).toBeCloseTo(30 / 30_015, 10);
  });
});

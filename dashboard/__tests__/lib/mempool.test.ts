import { describe, it, expect } from 'vitest';
import {
  parseTxpoolContent,
  classifyPresentTx,
  classifyAbsentTx,
  buildAgeHistogram,
  normalizeTxHash,
  parseQuantity,
  parseWei,
  AGE_BUCKETS,
} from '@/lib/mempool';

const HASH_A = '0x' + 'a'.repeat(64);
const HASH_B = '0x' + 'B'.repeat(64); // uppercase variant — must normalize
const HASH_C = '0x' + 'c'.repeat(64);
const ADDR = '0x' + '1'.repeat(40);

describe('normalizeTxHash', () => {
  it('accepts and lowercases valid hashes', () => {
    expect(normalizeTxHash(HASH_B)).toBe(HASH_B.toLowerCase());
  });
  it('rejects malformed / hostile input', () => {
    expect(normalizeTxHash('0x1234')).toBeNull();
    expect(normalizeTxHash('<script>alert(1)</script>')).toBeNull();
    expect(normalizeTxHash(42)).toBeNull();
    expect(normalizeTxHash(null)).toBeNull();
  });
});

describe('parseQuantity / parseWei', () => {
  it('parses hex and decimal quantities', () => {
    expect(parseQuantity('0x1a')).toBe(26);
    expect(parseQuantity('26')).toBe(26);
    expect(parseQuantity(7)).toBe(7);
    expect(parseQuantity('nope')).toBeNull();
  });
  it('keeps large wei values exact as decimal strings', () => {
    expect(parseWei('0xde0b6b3a7640000')).toBe('1000000000000000000');
    expect(parseWei('25000000000')).toBe('25000000000');
    expect(parseWei('0xzz')).toBeNull();
  });
});

describe('parseTxpoolContent', () => {
  it('parses geth-style txpool_content (hex nonce keys, hex fields)', () => {
    const raw = {
      pending: {
        [ADDR]: {
          '0x9': { hash: HASH_A, from: ADDR, nonce: '0x9', gasPrice: '0x3b9aca00' },
        },
      },
      queued: {
        [ADDR]: {
          '0xa': { hash: HASH_B, from: ADDR, nonce: '0xa', gasPrice: '0x3b9aca00' },
        },
      },
    };
    const txs = parseTxpoolContent(raw);
    expect(txs).toHaveLength(2);
    expect(txs[0]).toEqual({
      hash: HASH_A,
      from: ADDR,
      nonce: 9,
      gasPriceWei: '1000000000',
    });
    // uppercase hash normalized
    expect(txs[1]!.hash).toBe(HASH_B.toLowerCase());
  });

  it('handles decimal nonce keys (XDC node variant) and falls back to account key for from', () => {
    const raw = {
      pending: {
        [ADDR]: {
          '12': { hash: HASH_A, nonce: '12', gasPrice: '25000000000' },
        },
      },
    };
    const txs = parseTxpoolContent(raw);
    expect(txs).toHaveLength(1);
    expect(txs[0]!.from).toBe(ADDR);
    expect(txs[0]!.nonce).toBe(12);
    expect(txs[0]!.gasPriceWei).toBe('25000000000');
  });

  it('skips txs without a valid hash and dedupes across sections', () => {
    const raw = {
      pending: {
        [ADDR]: {
          '0x1': { hash: 'not-a-hash', nonce: '0x1' },
          '0x2': { hash: HASH_A, nonce: '0x2' },
        },
      },
      queued: {
        [ADDR]: {
          '0x2': { hash: HASH_A, nonce: '0x2' }, // same hash in both sections
        },
      },
    };
    const txs = parseTxpoolContent(raw);
    expect(txs).toHaveLength(1);
    expect(txs[0]!.hash).toBe(HASH_A);
  });

  it('caps the number of tracked txs', () => {
    const nonceMap: Record<string, unknown> = {};
    for (let i = 0; i < 50; i++) {
      nonceMap[String(i)] = { hash: '0x' + String(i).padStart(64, 'ab'.slice(0, 2)).slice(0, 66).padEnd(66, '0'), nonce: String(i) };
    }
    // rebuild with guaranteed-valid unique hashes
    const entries = Object.keys(nonceMap);
    entries.forEach((k, i) => {
      (nonceMap[k] as any).hash = '0x' + i.toString(16).padStart(64, '0');
    });
    const raw = { pending: { [ADDR]: nonceMap } };
    expect(parseTxpoolContent(raw, 10)).toHaveLength(10);
  });

  it('returns empty for non-object / null input', () => {
    expect(parseTxpoolContent(null)).toEqual([]);
    expect(parseTxpoolContent('error')).toEqual([]);
    expect(parseTxpoolContent({ pending: null })).toEqual([]);
  });
});

describe('classifyPresentTx', () => {
  const thresholds = { minSamples: 5, minAgeMs: 10 * 60 * 1000 };
  const now = 1_000_000_000_000;

  it('stays pending below both thresholds', () => {
    expect(classifyPresentTx({ seenCount: 2, firstSeenAtMs: now - 60_000 }, now, thresholds)).toBe('pending');
  });

  it('goes stuck after minSamples sightings', () => {
    expect(classifyPresentTx({ seenCount: 5, firstSeenAtMs: now - 30_000 }, now, thresholds)).toBe('stuck');
  });

  it('goes stuck after minAgeMs even with few samples', () => {
    expect(classifyPresentTx({ seenCount: 2, firstSeenAtMs: now - 11 * 60 * 1000 }, now, thresholds)).toBe('stuck');
  });
});

describe('classifyAbsentTx', () => {
  it('is mined when a receipt with a block number exists', () => {
    expect(classifyAbsentTx({ blockNumber: '0x123' })).toBe('mined');
    expect(classifyAbsentTx({ blockNumber: 291 })).toBe('mined');
  });

  it('is dropped when no receipt or no block number', () => {
    expect(classifyAbsentTx(null)).toBe('dropped');
    expect(classifyAbsentTx({})).toBe('dropped');
    expect(classifyAbsentTx({ blockNumber: '0x0' })).toBe('dropped');
  });
});

describe('buildAgeHistogram', () => {
  it('buckets ages into the fixed histogram', () => {
    const ages = [30_000, 120_000, 600_000, 1_200_000, 7_200_000, 10_800_000];
    const hist = buildAgeHistogram(ages);
    expect(hist).toHaveLength(AGE_BUCKETS.length);
    expect(hist.map((b) => b.count)).toEqual([1, 1, 1, 1, 2]);
  });

  it('ignores negative / non-finite ages', () => {
    const hist = buildAgeHistogram([-5, NaN, Infinity]);
    expect(hist.every((b) => b.count === 0)).toBe(true);
  });
});

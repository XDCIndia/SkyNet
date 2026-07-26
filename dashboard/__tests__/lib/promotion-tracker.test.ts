import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  rankCandidates,
  computeCutoffStakeXdc,
  blocksToNextEpoch,
  estimateBlocksToPromotion,
  buildPromotionTracker,
  fetchLastSealingActivity,
  parseStakeXdc,
  MASTERNODE_SET_SIZE,
  CandidateInput,
} from '@/lib/promotion-tracker';

function candidate(n: number, stakeXdc: number, tier: CandidateInput['tier'] = 'standby'): CandidateInput {
  const hex = n.toString(16).padStart(40, '0');
  return {
    address: `0x${hex}`,
    xdcAddress: `xdc${hex}`,
    stakeXdc,
    tier,
  };
}

describe('parseStakeXdc', () => {
  it('parses formatted stake strings', () => {
    expect(parseStakeXdc('9,850,000.00')).toBe(9850000);
    expect(parseStakeXdc('160,000.50')).toBe(160000.5);
  });

  it('returns 0 for missing or malformed input', () => {
    expect(parseStakeXdc(undefined)).toBe(0);
    expect(parseStakeXdc('')).toBe(0);
    expect(parseStakeXdc('not-a-number')).toBe(0);
  });
});

describe('rankCandidates', () => {
  it('ranks by stake descending with deterministic tie-break', () => {
    const ranked = rankCandidates([
      candidate(2, 100),
      candidate(1, 100),
      candidate(3, 50),
    ]);
    expect(ranked.map((r) => r.rank)).toEqual([1, 2, 3]);
    expect(ranked.map((r) => r.stakeXdc)).toEqual([100, 100, 50]);
    // Ties break on address ascending
    expect(ranked[0]!.address < ranked[1]!.address).toBe(true);
  });

  it('does not mutate the input array', () => {
    const input = [candidate(1, 10), candidate(2, 20)];
    rankCandidates(input);
    expect(input[0]!.stakeXdc).toBe(10);
  });
});

describe('computeCutoffStakeXdc', () => {
  it('returns the stake at the cutoff rank', () => {
    const ranked = rankCandidates(
      Array.from({ length: 150 }, (_, i) => candidate(i + 1, 1000 - i))
    );
    expect(computeCutoffStakeXdc(ranked, 108)).toBe(1000 - 107);
  });

  it('returns 0 when there are fewer candidates than the set size', () => {
    const ranked = rankCandidates([candidate(1, 500), candidate(2, 400)]);
    expect(computeCutoffStakeXdc(ranked, 108)).toBe(0);
  });
});

describe('blocksToNextEpoch', () => {
  it('counts remaining blocks in the epoch', () => {
    expect(blocksToNextEpoch(810, 900)).toBe(90);
    expect(blocksToNextEpoch(1, 900)).toBe(899);
  });

  it('treats an exact boundary as a full epoch remaining', () => {
    expect(blocksToNextEpoch(900, 900)).toBe(900);
    expect(blocksToNextEpoch(0, 900)).toBe(900);
  });
});

describe('estimateBlocksToPromotion', () => {
  it('returns 0 for active masternodes (already sealing)', () => {
    expect(
      estimateBlocksToPromotion({ rank: 5, tier: 'active', blockNumber: 810 })
    ).toBe(0);
  });

  it('returns blocks to next epoch for standby candidates with qualifying stake', () => {
    expect(
      estimateBlocksToPromotion({ rank: MASTERNODE_SET_SIZE, tier: 'standby', blockNumber: 810 })
    ).toBe(90);
  });

  it('returns null for candidates ranked outside the set (stake-gated)', () => {
    expect(
      estimateBlocksToPromotion({ rank: MASTERNODE_SET_SIZE + 1, tier: 'standby', blockNumber: 810 })
    ).toBeNull();
  });
});

describe('buildPromotionTracker', () => {
  const now = new Date('2026-07-26T00:00:00Z');

  it('computes gap-to-promotion and buffer around the cutoff', () => {
    // Set size 3 for a compact fixture
    const candidates = [
      candidate(1, 300, 'active'),
      candidate(2, 200, 'active'),
      candidate(3, 100, 'active'), // cutoff
      candidate(4, 90, 'standby'),
      candidate(5, 10, 'standby'),
    ];
    const tracker = buildPromotionTracker({
      epoch: 1,
      blockNumber: 810,
      candidates,
      setSize: 3,
      epochBlockCount: 900,
      now,
    });

    expect(tracker.cutoffStakeXdc).toBe(100);
    expect(tracker.blocksToNextEpoch).toBe(90);
    expect(tracker.estNextEpochAt).toBe('2026-07-26T00:03:00.000Z');

    const byRank = new Map(tracker.candidates.map((c) => [c.rank, c]));
    expect(byRank.get(3)!.isInMasternodeSet).toBe(true);
    expect(byRank.get(3)!.votesBufferAboveCutoffXdc).toBe(0);
    expect(byRank.get(3)!.votesToPromoteXdc).toBeNull();
    expect(byRank.get(4)!.votesToPromoteXdc).toBe(10);
    expect(byRank.get(4)!.votesBufferAboveCutoffXdc).toBeNull();
    expect(byRank.get(4)!.estBlocksToPromotion).toBeNull(); // stake-gated
    expect(byRank.get(1)!.estBlocksToPromotion).toBe(0); // active
  });

  it('emits null gap/buffer when no cutoff exists (fewer candidates than set size)', () => {
    const tracker = buildPromotionTracker({
      epoch: 0,
      blockNumber: 100,
      candidates: [candidate(1, 10, 'standby')],
      setSize: 108,
      now,
    });
    expect(tracker.cutoffStakeXdc).toBe(0);
    expect(tracker.cutoffAddress).toBeNull();
    expect(tracker.candidates[0]!.votesToPromoteXdc).toBeNull();
    expect(tracker.candidates[0]!.votesBufferAboveCutoffXdc).toBeNull();
  });

  it('attaches last-sealing info when provided', () => {
    const sealing = new Map([
      ['0x' + (1).toString(16).padStart(40, '0'), { blockNumber: 899, sealedAt: '2026-07-25T23:59:00Z' }],
    ]);
    const tracker = buildPromotionTracker({
      epoch: 0,
      blockNumber: 900,
      candidates: [candidate(1, 10, 'active'), candidate(2, 5, 'standby')],
      sealing,
      now,
    });
    expect(tracker.candidates[0]!.lastSealedBlock).toBe(899);
    expect(tracker.candidates[0]!.lastSealedAt).toBe('2026-07-25T23:59:00Z');
    expect(tracker.candidates[1]!.lastSealedBlock).toBeNull();
  });
});

describe('fetchLastSealingActivity (mocked RPC)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function blockResponse(n: number, miner: string, ts: number) {
    return {
      jsonrpc: '2.0',
      id: n,
      result: {
        number: '0x' + n.toString(16),
        miner,
        timestamp: '0x' + ts.toString(16),
      },
    };
  }

  it('maps the most recent sealed block per miner from a batched response', async () => {
    const responses = [
      blockResponse(98, '0xAAA', 1000),
      blockResponse(99, '0xbbb', 1002),
      blockResponse(100, '0xaaa', 1004), // same miner, more recent
    ];
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => responses,
    });
    vi.stubGlobal('fetch', fetchMock);

    const sealing = await fetchLastSealingActivity('http://rpc.test', 100, 3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Single batched JSON-RPC request
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(3);

    expect(sealing).not.toBeNull();
    expect(sealing!.get('0xaaa')!.blockNumber).toBe(100);
    expect(sealing!.get('0xaaa')!.sealedAt).toBe(new Date(1004 * 1000).toISOString());
    expect(sealing!.get('0xbbb')!.blockNumber).toBe(99);
  });

  it('skips errored batch entries without failing the scan', async () => {
    const responses = [
      { jsonrpc: '2.0', id: 99, error: { code: -32000, message: 'missing' } },
      blockResponse(100, '0xccc', 1004),
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => responses,
    }));

    const sealing = await fetchLastSealingActivity('http://rpc.test', 100, 2);
    expect(sealing!.size).toBe(1);
    expect(sealing!.get('0xccc')!.blockNumber).toBe(100);
  });

  it('returns null on HTTP failure (RPC 502/403) instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 502 }));
    await expect(fetchLastSealingActivity('http://rpc.test', 100, 5)).resolves.toBeNull();
  });

  it('returns null on network errors instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    await expect(fetchLastSealingActivity('http://rpc.test', 100, 5)).resolves.toBeNull();
  });

  it('returns null when the response is not a batch array', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ error: { code: -32600, message: 'batch disabled' } }),
    }));
    await expect(fetchLastSealingActivity('http://rpc.test', 100, 5)).resolves.toBeNull();
  });
});

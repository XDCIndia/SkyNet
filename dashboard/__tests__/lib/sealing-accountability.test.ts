import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  EPOCH_LENGTH,
  normalizeAddress,
  toXdcAddress,
  assignSlots,
  computeSealingAccountability,
  getEpochSealing,
  backfillRecentEpochs,
} from '@/lib/sealing-accountability';
import { mockQuery } from '@/lib/test-utils';

// Two valid-format masternode addresses used across the mocked fixtures
const MN_A = '0x' + 'aa'.repeat(20);
const MN_B = '0x' + 'bb'.repeat(20);
const MN_C = '0x' + 'cc'.repeat(20);

function makeRpcResponse(masternodes: string[]) {
  return {
    ok: true,
    json: async () => ({ result: { Masternodes: masternodes } }),
  } as Response;
}

describe('normalizeAddress', () => {
  it('normalizes 0x and xdc-prefixed addresses to lowercase 0x form', () => {
    expect(normalizeAddress('0x' + 'AB'.repeat(20))).toBe('0x' + 'ab'.repeat(20));
    expect(normalizeAddress('xdc' + 'CC'.repeat(20))).toBe(MN_C);
    expect(normalizeAddress(MN_A)).toBe(MN_A);
  });

  it('rejects malformed / hostile strings', () => {
    expect(normalizeAddress('not-an-address')).toBeNull();
    expect(normalizeAddress('0x1234')).toBeNull();
    expect(normalizeAddress('<script>alert(1)</script>')).toBeNull();
    expect(normalizeAddress('')).toBeNull();
    expect(normalizeAddress(null)).toBeNull();
    expect(normalizeAddress(undefined)).toBeNull();
  });
});

describe('toXdcAddress', () => {
  it('converts 0x to xdc prefix', () => {
    expect(toXdcAddress(MN_A)).toBe('xdc' + 'aa'.repeat(20));
  });
});

describe('assignSlots', () => {
  it('rotates slots round-robin over the masternode set', () => {
    const slots = assignSlots(5, [MN_A, MN_B, MN_C]);
    expect(slots.size).toBe(EPOCH_LENGTH);
    expect(slots.get(0)).toBe(MN_A);
    expect(slots.get(1)).toBe(MN_B);
    expect(slots.get(2)).toBe(MN_C);
    expect(slots.get(3)).toBe(MN_A);
    expect(slots.get(899)).toBe([MN_A, MN_B, MN_C][899 % 3]);
  });

  it('returns empty assignment for an empty set', () => {
    expect(assignSlots(5, []).size).toBe(0);
  });
});

describe('computeSealingAccountability (mocked block/seal data)', () => {
  const epoch = 10;
  const start = epoch * EPOCH_LENGTH; // 9000

  it('computes per-masternode assigned/sealed/missed and rates', () => {
    // 2 masternodes -> 450 assigned slots each. A seals all of its slots;
    // B seals only every other assigned slot.
    const blocks = [];
    for (let s = 0; s < EPOCH_LENGTH; s++) {
      if (s % 2 === 0) {
        blocks.push({ blockNumber: start + s, miner: MN_A }); // A's slot, sealed
      } else if (s % 4 === 1) {
        blocks.push({ blockNumber: start + s, miner: MN_B }); // B's slot, sealed
      }
      // s % 4 === 3 -> B's slot, missed (no block from B)
    }

    const result = computeSealingAccountability(epoch, [MN_A, MN_B], blocks);
    const a = result.masternodes.find((m) => m.address === MN_A)!;
    const b = result.masternodes.find((m) => m.address === MN_B)!;

    expect(a.assignedSlots).toBe(450);
    expect(a.sealedSlots).toBe(450);
    expect(a.missedSlots).toBe(0);
    expect(a.sealRate).toBe(100);

    expect(b.assignedSlots).toBe(450);
    expect(b.sealedSlots).toBe(225);
    expect(b.missedSlots).toBe(225);
    expect(b.sealRate).toBe(50);

    expect(result.summary.sealedSlots).toBe(675);
    expect(result.summary.missedSlots).toBe(225);
    expect(result.summary.sealRate).toBe(75);
    expect(result.startBlock).toBe(start);
    expect(result.endBlock).toBe(start + EPOCH_LENGTH - 1);
  });

  it('ignores blocks outside the epoch range and out-of-set miners', () => {
    const blocks = [
      { blockNumber: start - 1, miner: MN_A },              // previous epoch
      { blockNumber: start + EPOCH_LENGTH, miner: MN_A },   // next epoch
      { blockNumber: start, miner: MN_C },                  // not in set
      { blockNumber: start + 2, miner: MN_A },              // in range, in set
    ];
    const result = computeSealingAccountability(epoch, [MN_A, MN_B], blocks);
    const a = result.masternodes.find((m) => m.address === MN_A)!;

    expect(result.summary.observedBlocks).toBe(2); // only in-range blocks
    expect(a.sealedSlots).toBe(1);
  });

  it('matches miners case-insensitively and xdc-prefixed', () => {
    const blocks = [
      { blockNumber: start, miner: 'xdc' + 'AA'.repeat(20) }, // A's first slot
    ];
    const result = computeSealingAccountability(epoch, [MN_A, MN_B], blocks);
    const a = result.masternodes.find((m) => m.address === MN_A)!;
    expect(a.sealedSlots).toBe(1);
  });

  it('skips malformed masternode entries from the set', () => {
    const result = computeSealingAccountability(epoch, [MN_A, '<script>'], []);
    expect(result.masternodes).toHaveLength(1);
    expect(result.masternodes[0]!.address).toBe(MN_A);
  });

  it('handles empty block data (everyone missed everything)', () => {
    const result = computeSealingAccountability(epoch, [MN_A, MN_B], []);
    expect(result.summary.sealRate).toBe(0);
    expect(result.summary.missedSlots).toBe(EPOCH_LENGTH);
  });
});

describe('getEpochSealing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns cached stats when sealing_stats has rows', async () => {
    mockQuery.mockResolvedValueOnce([
      {
        masternode: MN_A,
        assigned_slots: 8,
        sealed_slots: 7,
        missed_slots: 1,
        seal_rate: '87.50',
        computed_at: new Date('2026-01-01T00:00:00Z'),
      },
    ]);

    const result = await getEpochSealing(7001); // unique epoch: avoids memoization bleed
    expect(result.status).toBe('ok');
    expect(result.source).toBe('cache');
    expect(result.masternodes).toHaveLength(1);
    expect(result.masternodes[0]!.sealRate).toBe(87.5);
    expect(result.summary.sealRate).toBe(87.5);
  });

  it('computes from observed blocks + RPC masternode set on cache miss', async () => {
    mockQuery
      .mockResolvedValueOnce([]) // cache miss
      .mockResolvedValueOnce([   // observed blocks
        { number: (7002 * EPOCH_LENGTH).toString(), miner: MN_A },
        { number: (7002 * EPOCH_LENGTH + 1).toString(), miner: MN_B },
      ])
      .mockResolvedValue(undefined); // persist upserts

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(makeRpcResponse([MN_A, MN_B])));

    const result = await getEpochSealing(7002);
    expect(result.status).toBe('ok');
    expect(result.source).toBe('computed');
    const a = result.masternodes.find((m) => m.address === MN_A)!;
    expect(a.sealedSlots).toBe(1);
    expect(a.assignedSlots).toBe(450);
  });

  it('degrades gracefully to unavailable when RPC fails', async () => {
    mockQuery
      .mockResolvedValueOnce([]) // cache miss
      .mockResolvedValueOnce([{ number: (7003 * EPOCH_LENGTH).toString(), miner: MN_A }]);

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('RPC error: 502')));

    const result = await getEpochSealing(7003);
    expect(result.status).toBe('unavailable');
    expect(result.error).toContain('RPC unavailable');
    expect(result.masternodes).toHaveLength(0);
  });

  it('returns no_data when no blocks were observed for the epoch', async () => {
    mockQuery
      .mockResolvedValueOnce([]) // cache miss
      .mockResolvedValueOnce([]); // no observed blocks

    const result = await getEpochSealing(7004);
    expect(result.status).toBe('no_data');
  });
});

// #813: the backfill job (services/background-jobs.ts's 'SealingAccountability',
// every 5 min) used to swallow every failure unconditionally, so a
// permanently-failing RPC dependency ran forever without ever tripping the
// scheduler's own consecutive-failure alert (lib/job-monitor.ts). It must now
// throw when the RPC dependency is the reason nothing got persisted, so
// scheduleJob's existing reportJobRun(name, false, err) — and the alert it
// raises after JOB_FAILURE_ALERT_THRESHOLD consecutive cycles — actually
// fires.
describe('backfillRecentEpochs (#813)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('throws when the masternode-set RPC is unavailable, stopping after the first failed epoch', async () => {
    const blockQuerySqls: string[] = [];
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('MAX(number)')) return [{ max_number: '9000' }];
      if (sql.includes('skynet.sealing_stats')) return []; // never cached
      if (sql.includes('skynet.stats_blocks')) {
        blockQuerySqls.push(sql);
        return [{ number: '9000', miner: MN_A }];
      }
      return [];
    });
    const fetchMock = vi.fn().mockRejectedValue(new Error('RPC error: 403'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(backfillRecentEpochs(3)).rejects.toThrow(
      /masternode-set RPC unavailable \(stopped after 1 of 3 epoch/
    );
    // #813 cost reduction: only the first (failing) epoch's observed-blocks
    // query and RPC call should have run — the other 2 of 3 are skipped
    // rather than repeating a call to the same broken endpoint.
    expect(blockQuerySqls).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not throw when at least one attempted epoch is genuinely no_data rather than RPC-unavailable', async () => {
    let blockQueryCalls = 0;
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('MAX(number)')) return [{ max_number: '9000' }];
      if (sql.includes('skynet.sealing_stats')) return [];
      if (sql.includes('skynet.stats_blocks')) {
        blockQueryCalls++;
        // First attempted epoch has no observed blocks at all (no_data);
        // the rest do, so they fall through to the (failing) RPC call.
        return blockQueryCalls === 1 ? [] : [{ number: '9000', miner: MN_A }];
      }
      return [];
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('RPC error: 403')));

    await expect(backfillRecentEpochs(3)).resolves.toBeUndefined();
  });

  it('does not throw when the RPC succeeds for at least one epoch', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('MAX(number)')) return [{ max_number: '9000' }];
      if (sql.includes('skynet.sealing_stats')) return [];
      if (sql.includes('skynet.stats_blocks')) return [{ number: '9000', miner: MN_A }];
      return [];
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(makeRpcResponse([MN_A])));

    await expect(backfillRecentEpochs(3)).resolves.toBeUndefined();
  });

  it('does nothing and does not throw when no blocks have been observed at all yet', async () => {
    mockQuery.mockResolvedValueOnce([{ max_number: null }]);

    await expect(backfillRecentEpochs(3)).resolves.toBeUndefined();
    // Only the maxBlock lookup should have run — no per-epoch queries.
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});

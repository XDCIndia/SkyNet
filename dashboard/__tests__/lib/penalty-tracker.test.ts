import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  diffPenaltySets,
  getRecordedPenalizedSet,
  recordPenaltyEvents,
  listPenaltyEvents,
  summarizePenaltyEvents,
  normalizeAddress,
} from '@/lib/penalty-tracker';
import { mockQuery } from '@/lib/test-utils';

// Fixtures: XDPoS penalized-set observations across two epochs (900 blocks each)
const EPOCH_PREV = 12450;
const EPOCH_CURR = 12451;
const BLOCK_CURR = EPOCH_CURR * 900;

const MN_A = '0x1111111111111111111111111111111111111111';
const MN_B = '0x2222222222222222222222222222222222222222';
const MN_C = '0x3333333333333333333333333333333333333333';

const SET_PREV = [MN_A, MN_B]; // penalized last epoch
const SET_CURR = [MN_B, MN_C]; // A released, C newly penalized

describe('penalty-tracker: diffPenaltySets', () => {
  it('detects newly penalized and released addresses', () => {
    const events = diffPenaltySets(SET_PREV, SET_CURR, EPOCH_CURR, BLOCK_CURR);

    expect(events).toHaveLength(2);
    const penalized = events.find((e) => e.eventType === 'penalized');
    const released = events.find((e) => e.eventType === 'released');
    expect(penalized).toMatchObject({ address: MN_C, epoch: EPOCH_CURR, blockNumber: BLOCK_CURR });
    expect(released).toMatchObject({ address: MN_A, epoch: EPOCH_CURR, blockNumber: BLOCK_CURR });
  });

  it('returns no events when the sets are identical', () => {
    expect(diffPenaltySets(SET_PREV, SET_PREV, EPOCH_CURR, BLOCK_CURR)).toEqual([]);
  });

  it('treats an empty previous set as all-new penalties', () => {
    const events = diffPenaltySets([], SET_CURR, EPOCH_CURR, BLOCK_CURR);
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.eventType === 'penalized')).toBe(true);
  });

  it('is case-insensitive and accepts xdc-prefixed input', () => {
    const mixedPrev = [MN_A.toUpperCase().replace('0X', '0x'), 'xdc' + MN_B.slice(2)];
    expect(diffPenaltySets(mixedPrev, SET_PREV, EPOCH_CURR, BLOCK_CURR)).toEqual([]);
  });

  it('dedupes duplicate entries in the input sets', () => {
    const events = diffPenaltySets([MN_A, MN_A], [MN_A, MN_B, MN_B], EPOCH_CURR, null);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ address: MN_B, eventType: 'penalized', blockNumber: null });
  });

  it('sorts events by address for deterministic output', () => {
    const events = diffPenaltySets([], [MN_C, MN_A, MN_B], EPOCH_CURR, BLOCK_CURR);
    expect(events.map((e) => e.address)).toEqual([MN_A, MN_B, MN_C]);
  });
});

describe('penalty-tracker: normalizeAddress', () => {
  it('normalizes xdc-prefixed and mixed-case addresses', () => {
    expect(normalizeAddress('xdc' + MN_A.slice(2))).toBe(MN_A);
    expect(normalizeAddress(MN_A.toUpperCase().replace('0X', '0x'))).toBe(MN_A);
  });
});

describe('penalty-tracker: getRecordedPenalizedSet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reconstructs the current penalized set from latest-per-address rows', async () => {
    // DISTINCT ON (address) already applied by SQL — fixture is the post-query view
    mockQuery.mockResolvedValue([
      { address: MN_A, event_type: 'released' },
      { address: MN_B, event_type: 'penalized' },
      { address: MN_C, event_type: 'penalized' },
    ]);

    const set = await getRecordedPenalizedSet();
    expect([...set].sort()).toEqual([MN_B, MN_C].sort());
  });

  it('returns an empty set when no events are recorded', async () => {
    mockQuery.mockResolvedValue([]);
    const set = await getRecordedPenalizedSet();
    expect(set.size).toBe(0);
  });
});

describe('penalty-tracker: recordPenaltyEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('inserts each event with an ON CONFLICT guard and counts inserted rows', async () => {
    mockQuery.mockResolvedValue([{ id: '1' }]);
    const events = diffPenaltySets(SET_PREV, SET_CURR, EPOCH_CURR, BLOCK_CURR);

    const inserted = await recordPenaltyEvents(events);

    expect(inserted).toBe(2);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('INSERT INTO skynet.penalty_events');
    expect(sql).toContain('ON CONFLICT');
    expect(params).toEqual([MN_A, EPOCH_CURR, BLOCK_CURR, 'released']);
  });

  it('counts zero when conflicts are skipped', async () => {
    mockQuery.mockResolvedValue([]); // ON CONFLICT DO NOTHING -> no RETURNING rows
    const events = diffPenaltySets([], [MN_A], EPOCH_CURR, BLOCK_CURR);
    expect(await recordPenaltyEvents(events)).toBe(0);
  });
});

describe('penalty-tracker: listPenaltyEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps rows to camelCase events with total count', async () => {
    mockQuery.mockResolvedValue([
      {
        id: '7',
        address: MN_C,
        epoch: EPOCH_CURR,
        block_number: String(BLOCK_CURR),
        event_type: 'penalized',
        detected_at: '2026-07-26T00:00:00.000Z',
        total_count: '1',
      },
    ]);

    const result = await listPenaltyEvents({ address: 'xdc' + MN_C.slice(2), eventType: 'penalized' });

    expect(result).not.toBeNull();
    expect(result!.total).toBe(1);
    expect(result!.events[0]).toEqual({
      address: MN_C,
      epoch: EPOCH_CURR,
      blockNumber: BLOCK_CURR,
      eventType: 'penalized',
      detectedAt: '2026-07-26T00:00:00.000Z',
    });
    // address filter is normalized before reaching the query params
    expect(mockQuery.mock.calls[0][1][0]).toBe(MN_C);
  });

  it('returns null when the penalty_events table does not exist (42P01)', async () => {
    mockQuery.mockRejectedValue(Object.assign(new Error('relation does not exist'), { code: '42P01' }));
    expect(await listPenaltyEvents()).toBeNull();
  });

  it('rethrows unexpected database errors', async () => {
    mockQuery.mockRejectedValue(new Error('connection reset'));
    await expect(listPenaltyEvents()).rejects.toThrow('connection reset');
  });
});

describe('penalty-tracker: summarizePenaltyEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 24h counters', async () => {
    mockQuery.mockResolvedValue([
      { penalized_last_24h: '3', released_last_24h: '1', distinct_penalized_last_24h: '2' },
    ]);
    expect(await summarizePenaltyEvents()).toEqual({
      penalizedLast24h: 3,
      releasedLast24h: 1,
      distinctPenalizedLast24h: 2,
    });
  });

  it('returns null when the table is missing', async () => {
    mockQuery.mockRejectedValue(Object.assign(new Error('relation does not exist'), { code: '42P01' }));
    expect(await summarizePenaltyEvents()).toBeNull();
  });
});

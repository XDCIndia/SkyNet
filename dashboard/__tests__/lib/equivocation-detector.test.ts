import { describe, it, expect } from 'vitest';
import {
  detectEquivocations,
  type BlockObservation,
} from '@/lib/equivocation-detector';

// Valid-format addresses / hashes used across the fixtures
const MN_A = '0x' + 'aa'.repeat(20);
const MN_B = '0x' + 'bb'.repeat(20);
const HASH_1 = '0x' + '11'.repeat(32);
const HASH_2 = '0x' + '22'.repeat(32);
const HASH_3 = '0x' + '33'.repeat(32);

function obs(
  blockNumber: number,
  producer: string | null,
  blockHash: string | null,
  roundNumber: number | null = null,
): BlockObservation {
  return { blockNumber, producer, blockHash, roundNumber, observedAt: null };
}

describe('detectEquivocations', () => {
  it('flags a masternode signing two different blocks at the same height', () => {
    const events = detectEquivocations([
      obs(100, MN_A, HASH_1, 0),
      obs(100, MN_A, HASH_2, 0),
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      masternode: MN_A,
      xdcAddress: 'xdc' + MN_A.slice(2),
      blockNumber: 100,
      roundNumber: 0,
      blockHashA: HASH_1,
      blockHashB: HASH_2,
      severity: 'critical',
    });
  });

  it('ignores same-hash duplicates from normal multi-node reporting', () => {
    const events = detectEquivocations([
      obs(100, MN_A, HASH_1),
      obs(100, MN_A, HASH_1),
      obs(100, MN_A, HASH_1),
    ]);
    expect(events).toHaveLength(0);
  });

  it('ignores different producers at the same height (fork coverage, not equivocation)', () => {
    const events = detectEquivocations([
      obs(100, MN_A, HASH_1),
      obs(100, MN_B, HASH_2),
    ]);
    expect(events).toHaveLength(0);
  });

  it('attributes the equivocation to the masternode, not the reporting peers', () => {
    const events = detectEquivocations([
      obs(100, MN_A, HASH_1),
      obs(100, MN_B, HASH_1),
      obs(100, MN_A, HASH_2),
      obs(100, MN_B, HASH_1),
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]!.masternode).toBe(MN_A);
  });

  it('stores the hash pair in sorted order for idempotent persistence', () => {
    const events = detectEquivocations([
      obs(100, MN_A, HASH_2),
      obs(100, MN_A, HASH_1),
    ]);

    expect(events[0]!.blockHashA).toBe(HASH_1);
    expect(events[0]!.blockHashB).toBe(HASH_2);
  });

  it('emits one event per (height, masternode) even with three conflicting hashes', () => {
    const events = detectEquivocations([
      obs(100, MN_A, HASH_3),
      obs(100, MN_A, HASH_1),
      obs(100, MN_A, HASH_2),
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]!.blockHashA).toBe(HASH_1);
    expect(events[0]!.blockHashB).toBe(HASH_2);
  });

  it('detects equivocations at different heights independently, lowest first', () => {
    const events = detectEquivocations([
      obs(200, MN_B, HASH_1),
      obs(100, MN_A, HASH_1),
      obs(200, MN_B, HASH_2),
      obs(100, MN_A, HASH_2),
    ]);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ blockNumber: 100, masternode: MN_A });
    expect(events[1]).toMatchObject({ blockNumber: 200, masternode: MN_B });
  });

  it('normalizes xdc-prefixed and mixed-case producers and hashes', () => {
    const events = detectEquivocations([
      obs(100, 'xdc' + MN_A.slice(2).toUpperCase(), HASH_1.toUpperCase()),
      obs(100, MN_A, HASH_2),
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]!.masternode).toBe(MN_A);
    expect(events[0]!.blockHashA).toBe(HASH_1);
  });

  it('keeps the lowest reported round number', () => {
    const events = detectEquivocations([
      obs(100, MN_A, HASH_1, 3),
      obs(100, MN_A, HASH_2, 1),
    ]);
    expect(events[0]!.roundNumber).toBe(1);
  });

  it('skips observations without producer, hash, or a finite height', () => {
    const events = detectEquivocations([
      obs(100, null, HASH_1),
      obs(100, MN_A, null),
      obs(NaN, MN_A, HASH_1),
      obs(100, '0xnotanaddress', HASH_1),
    ]);
    expect(events).toHaveLength(0);
  });

  it('returns an empty list for no observations', () => {
    expect(detectEquivocations([])).toEqual([]);
  });
});

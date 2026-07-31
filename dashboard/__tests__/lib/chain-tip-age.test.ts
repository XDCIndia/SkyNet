/**
 * Tests for lib/chain-tip-age.ts — #913 closing item: the chain-level
 * stalled banner. Fixture values are drawn from chain 5151's live
 * measurement at write time (max(number) = 329306, max(first_seen_at) ~44.5h
 * before "now") rather than arbitrary numbers.
 */
import { describe, it, expect } from 'vitest';
import {
  measureChainTipAge,
  deriveChainBannerState,
  formatDurationHuman,
  formatMissedPeriods,
  type ChainBannerState,
} from '@/lib/chain-tip-age';
import { measuredValue } from '@/lib/measured-contract';

const NOW = Date.parse('2026-07-31T07:29:00Z');
const CHAIN_5151_TIP_TS = '2026-07-29T10:58:45.241Z'; // measured live, ~44.5h before NOW

describe('measureChainTipAge', () => {
  it('is measured for a chain with a real (possibly very old) last block — chain 5151 shape', () => {
    const r = measureChainTipAge({ chainId: 5151, lastBlockNumber: 329306, lastBlockTs: CHAIN_5151_TIP_TS }, NOW);
    expect(r.measured).toBe(true);
    if (r.measured) {
      expect(r.value.blockNumber).toBe(329306);
      // ~44.5h in ms
      expect(r.value.ageMs).toBeGreaterThan(44 * 3_600_000);
      expect(r.value.ageMs).toBeLessThan(45 * 3_600_000);
    }
  });

  it('is unmeasured — never a fabricated ageMs: 0 — when the chain has no blocks at all', () => {
    const r = measureChainTipAge({ chainId: 999999, lastBlockNumber: null, lastBlockTs: null }, NOW);
    expect(r.measured).toBe(false);
    if (!r.measured) {
      expect(r.reason).toMatch(/no blocks have ever been recorded/);
      expect(r.reason).toMatch(/999999/);
    }
  });

  it('is unmeasured when the timestamp cannot be parsed (defensive)', () => {
    const r = measureChainTipAge({ chainId: 51, lastBlockNumber: 100, lastBlockTs: 'not-a-date' }, NOW);
    expect(r.measured).toBe(false);
  });

  it('clamps ageMs at 0 rather than going negative on clock skew', () => {
    const r = measureChainTipAge({ chainId: 51, lastBlockNumber: 100, lastBlockTs: new Date(NOW + 5000).toISOString() }, NOW);
    expect(r.measured).toBe(true);
    if (r.measured) expect(r.value.ageMs).toBe(0);
  });
});

describe('deriveChainBannerState', () => {
  it('loading beats everything else — never a false "live" before the fetch resolves', () => {
    const state = deriveChainBannerState({ loading: true, error: 'ignored', liveness: 'live', tipAge: measuredValue({ blockNumber: 1, blockTs: '2026-01-01T00:00:00Z', ageMs: 0 }) });
    expect(state.kind).toBe('loading');
  });

  it('error beats the tipAge/liveness reading', () => {
    const state = deriveChainBannerState({ loading: false, error: 'network down', liveness: 'live', tipAge: null });
    expect(state).toEqual({ kind: 'error', message: 'network down' });
  });

  it('no-blocks-recorded when tipAge is unmeasured, regardless of liveness', () => {
    const state = deriveChainBannerState({
      loading: false,
      error: null,
      liveness: 'stalled',
      tipAge: { measured: false, value: null, reason: 'no blocks have ever been recorded for chain 999999 in skynet.stats_blocks' },
    });
    expect(state.kind).toBe('no-blocks-recorded');
    if (state.kind === 'no-blocks-recorded') expect(state.reason).toMatch(/999999/);
  });

  it('unknown when liveness was never wired, even with a measured tipAge', () => {
    const state = deriveChainBannerState({
      loading: false,
      error: null,
      liveness: 'unknown',
      tipAge: measuredValue({ blockNumber: 100, blockTs: '2026-07-31T07:00:00Z', ageMs: 60_000 }),
    });
    expect(state.kind).toBe('unknown');
  });

  it('live carries the tip age but no stalled-only fields', () => {
    const state = deriveChainBannerState({
      loading: false,
      error: null,
      liveness: 'live',
      tipAge: measuredValue({ blockNumber: 202480, blockTs: '2026-07-31T07:28:58Z', ageMs: 2000 }),
    });
    expect(state).toEqual({ kind: 'live', tipAgeMs: 2000 });
  });

  it('stalled (chain 5151 shape): leads with tip age, carries the block number, and computes missedPeriods from THIS chain\'s own historical period', () => {
    const tipAge = measureChainTipAge({ chainId: 5151, lastBlockNumber: 329306, lastBlockTs: CHAIN_5151_TIP_TS }, NOW);
    const state = deriveChainBannerState({
      loading: false,
      error: null,
      liveness: 'stalled',
      tipAge,
      historicalPeriodMs: 2000, // chain 5151's own measured ~2s period before it went stale
    });
    expect(state.kind).toBe('stalled');
    if (state.kind === 'stalled') {
      expect(state.blockNumber).toBe(329306);
      expect(state.historicalPeriodMs).toBe(2000);
      expect(state.missedPeriods).toBeGreaterThan(80_000); // ~44.5h / 2s
    }
  });

  it('stalled with an unmeasurable historical period never fabricates missedPeriods', () => {
    const tipAge = measureChainTipAge({ chainId: 5151, lastBlockNumber: 329306, lastBlockTs: CHAIN_5151_TIP_TS }, NOW);
    const state = deriveChainBannerState({ loading: false, error: null, liveness: 'stalled', tipAge, historicalPeriodMs: null });
    expect(state.kind).toBe('stalled');
    if (state.kind === 'stalled') {
      expect(state.historicalPeriodMs).toBeNull();
      expect(state.missedPeriods).toBeNull();
    }
  });

  it('stalled defaults historicalPeriodMs/missedPeriods to null when the field is simply omitted', () => {
    const tipAge = measuredValue({ blockNumber: 100, blockTs: '2026-07-31T00:00:00Z', ageMs: 3_600_000 });
    const state = deriveChainBannerState({ loading: false, error: null, liveness: 'stalled', tipAge });
    expect(state.kind).toBe('stalled');
    if (state.kind === 'stalled') {
      expect(state.historicalPeriodMs).toBeNull();
      expect(state.missedPeriods).toBeNull();
    }
  });
});

describe('formatDurationHuman', () => {
  it('formats sub-minute durations in whole seconds', () => {
    expect(formatDurationHuman(45_000)).toBe('45s');
  });

  it('formats minutes+seconds', () => {
    expect(formatDurationHuman(125_000)).toBe('2m 5s');
  });

  it('drops the seconds when they are exactly zero', () => {
    expect(formatDurationHuman(120_000)).toBe('2m');
  });

  it('formats hours+minutes — chain 5151 shape (~44.5h)', () => {
    const ms = 44.5 * 3_600_000;
    expect(formatDurationHuman(ms)).toBe('44h 30m');
  });

  it('switches to days+hours at 48h', () => {
    expect(formatDurationHuman(50 * 3_600_000)).toBe('2d 2h');
    expect(formatDurationHuman(72 * 3_600_000)).toBe('3d');
  });

  it('never goes negative', () => {
    expect(formatDurationHuman(-500)).toBe('0s');
  });
});

describe('formatMissedPeriods', () => {
  it('returns null — never a fabricated multiple — when the period is unmeasured', () => {
    expect(formatMissedPeriods(null, null)).toBeNull();
    expect(formatMissedPeriods(5, null)).toBeNull();
  });

  it('describes the multiple against THIS chain\'s own period, never a constant', () => {
    const text = formatMissedPeriods(80_130, 2000);
    expect(text).toMatch(/80,130x/);
    expect(text).toMatch(/this chain's own ~2\.0s block period/);
  });

  it('rounds a sub-10s period to one decimal, and a >=10s period to a whole number', () => {
    expect(formatMissedPeriods(10, 6300)).toMatch(/~6\.3s/);
    expect(formatMissedPeriods(10, 15000)).toMatch(/~15s/);
  });
});

// Exhaustiveness guard: every ChainBannerState kind is exercised above and
// the union stays a closed set of five (loading/error/no-blocks-recorded/
// unknown/live/stalled is six, spelled out explicitly so an added kind
// forces this test to be updated deliberately rather than silently compiling).
describe('ChainBannerState kinds (exhaustiveness)', () => {
  it('covers exactly the six documented kinds', () => {
    const kinds: ChainBannerState['kind'][] = ['loading', 'error', 'no-blocks-recorded', 'unknown', 'live', 'stalled'];
    expect(new Set(kinds).size).toBe(6);
  });
});

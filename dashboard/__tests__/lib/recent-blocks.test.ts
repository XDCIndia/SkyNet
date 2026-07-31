/**
 * Tests for lib/recent-blocks.ts — the pure helpers backing the #916 Recent
 * Blocks revamp (fleet mode, Seen column, Producer chip, explorer links).
 * This project's vitest runs in 'node' (no jsdom) — same precedent as
 * lib/stats-row.ts / lib/stats-underperformance.ts.
 */
import { describe, it, expect } from 'vitest';
import {
  fleetChainIds,
  computeSeenLag,
  rawSeenLagSec,
  producerChip,
  blockExplorerLink,
  explorerBaseUrl,
  explorerHost,
  formatUtcClock,
} from '@/lib/recent-blocks';
import type { StatsRecentBlock } from '@/lib/hooks/useWebSocket';

// ===========================================================================
// fleetChainIds — the union that fixes #916's primary defect ("all" mode
// discarding every chain but chartChainId's single slice).
// ===========================================================================
function net(chainId: number, active = 1) {
  return { chainId, active };
}

describe('fleetChainIds', () => {
  it('unions currently-active network summaries with recent-blocks chains', () => {
    const ids = fleetChainIds([net(50), net(51)], { '51': [], '34093': [] });
    expect(ids).toEqual(expect.arrayContaining([50, 51, 34093]));
    expect(ids).toHaveLength(3);
  });

  it('keeps a chain whose nodes dropped off but which still has recent block data', () => {
    // §5.2: never drop a chain that has block data just because its nodes
    // dropped off.
    const ids = fleetChainIds([], { '20931': [] });
    expect(ids).toEqual([20931]);
  });

  it('keeps a chain with active reporting nodes but no block data yet (becomes a stale row)', () => {
    const ids = fleetChainIds([net(5151)], null);
    expect(ids).toEqual([5151]);
  });

  it('excludes a chain with a v_stats_network row but zero currently-active nodes (measured: 49 all-time chain_ids, most permanently dead)', () => {
    // v_stats_network groups over every chain_id v_stats_nodes has EVER
    // recorded — admitting every row, not just active>0 ones, would balloon
    // fleet mode past the design's ~10-row budget with dead-chain rows that
    // will never recover.
    const ids = fleetChainIds([net(9821720740, 0)], null);
    expect(ids).toEqual([]);
  });

  it('sorts favourites first, then ascending id — static, not by height/freshness', () => {
    const ids = fleetChainIds(
      [net(20931), net(34093), net(87637), net(51), net(50), net(5151)],
      null
    );
    expect(ids).toEqual([50, 51, 5151, 34093, 20931, 87637]);
  });

  it('never produces duplicate ids for a chain present in both sources', () => {
    const ids = fleetChainIds([net(50)], { '50': [] });
    expect(ids).toEqual([50]);
  });

  it('handles a null recentByChain and empty network list without throwing', () => {
    expect(fleetChainIds([], null)).toEqual([]);
    expect(fleetChainIds([], undefined)).toEqual([]);
  });
});

// ===========================================================================
// computeSeenLag — §5.1/§6.5 Seen column.
// ===========================================================================
describe('computeSeenLag', () => {
  const T0 = '2026-01-01T00:00:00.000Z';

  it('formats sub-10s lag with one decimal', () => {
    const seen = new Date(new Date(T0).getTime() + 220).toISOString();
    const { text } = computeSeenLag(T0, seen);
    expect(text).toBe('+0.2s');
  });

  it('formats >=10s lag as whole seconds', () => {
    const seen = new Date(new Date(T0).getTime() + 12_340).toISOString();
    const { text } = computeSeenLag(T0, seen);
    expect(text).toBe('+12s');
  });

  it('renders "skew" for ANY negative lag, however small (#936 step 3 — the old <-1s guard was too tight)', () => {
    const seen = new Date(new Date(T0).getTime() - 400).toISOString();
    const { text, title } = computeSeenLag(T0, seen);
    expect(text).toBe('skew');
    expect(title).toContain('clock skew');
  });

  it('renders "skew" for the exact measured chain-27193/24681 magnitudes (-0.69s / -0.64s) that slipped past the old <-1s guard', () => {
    for (const deltaMs of [-690, -640, -980]) {
      const seen = new Date(new Date(T0).getTime() + deltaMs).toISOString();
      const { text } = computeSeenLag(T0, seen);
      expect(text).toBe('skew');
    }
  });

  it('renders "skew" for a lag beyond -1s too (unchanged behaviour at the larger magnitude)', () => {
    const seen = new Date(new Date(T0).getTime() - 5_000).toISOString();
    const { text, title } = computeSeenLag(T0, seen);
    expect(text).toBe('skew');
    expect(title).toContain('clock skew');
  });

  it('never renders a negative-looking number', () => {
    const seen = new Date(new Date(T0).getTime() - 10).toISOString();
    const { text } = computeSeenLag(T0, seen);
    expect(text).not.toMatch(/^-/);
    expect(text).toBe('skew');
  });

  it('rawSeenLagSec exposes the unformatted signed lag, negative when firstSeenAt precedes blockTs', () => {
    const seen = new Date(new Date(T0).getTime() - 690).toISOString();
    expect(rawSeenLagSec(T0, seen)).toBeCloseTo(-0.69, 5);
    expect(rawSeenLagSec(null, T0)).toBeNull();
    expect(rawSeenLagSec(T0, null)).toBeNull();
  });

  it('renders — with a distinguishing title when blockTs is null', () => {
    const { text, title } = computeSeenLag(null, T0);
    expect(text).toBe('—');
    expect(title).toContain('Producer timestamp not reported');
  });

  it('renders — with a distinguishing title when firstSeenAt is null', () => {
    const { text, title } = computeSeenLag(T0, null);
    expect(text).toBe('—');
    expect(title).toContain('Ingest time not recorded');
  });

  it('never uses generic "not available"/"no data" wording (rejected in phase-2 review)', () => {
    const cases = [
      computeSeenLag(null, T0),
      computeSeenLag(T0, null),
      computeSeenLag(T0, new Date(new Date(T0).getTime() - 5_000).toISOString()),
    ];
    for (const c of cases) {
      expect(c.title.toLowerCase()).not.toContain('not available');
      expect(c.title.toLowerCase()).not.toContain('no data');
    }
  });
});

// ===========================================================================
// producerChip — §5.1/§6.6 correlation chip. Never a node name, never a
// claim when there is no match.
// ===========================================================================
describe('producerChip', () => {
  it('renders ×N for a matching coinbase, case-insensitively', () => {
    const chip = producerChip('0xABCDEF0000000000000000000000000000000123', {
      '0xabcdef0000000000000000000000000000000123': 9,
    });
    expect(chip.label).toBe('×9');
    expect(chip.title).toContain('9');
    expect(chip.title).toContain('shared etherbase');
  });

  it('renders no chip (silence, not a claim) when the miner matches no monitored node', () => {
    const chip = producerChip('0xdead000000000000000000000000000000beef', {
      '0xabc0000000000000000000000000000000def1': 3,
    });
    expect(chip.label).toBeNull();
    expect(chip.title).toBeNull();
  });

  it('renders no chip when miner is null', () => {
    expect(producerChip(null, { '0xabc': 3 }).label).toBeNull();
  });

  it('renders no chip when no coinbase-count map was supplied at all', () => {
    expect(producerChip('0xabc', undefined).label).toBeNull();
  });

  it('singularizes the title for a count of exactly 1', () => {
    const chip = producerChip('0xabc', { '0xabc': 1 });
    expect(chip.title).toContain('1 recently-reporting monitored node ');
    expect(chip.title).not.toContain('nodes on this network');
  });

  // #935 — a non-sealed block's miner is 0x0000…0000; it must never earn a
  // correlation chip even if a (malformed) coinbaseCounts map somehow still
  // carried a zero-address key (coinbaseShareCountsByChain excludes it
  // upstream — see lib/stats-row.test.ts — but this is defence in depth).
  it('never renders a chip for the zero-address miner, even if the map has a stray zero-address key', () => {
    const zero = '0x0000000000000000000000000000000000000000';
    const chip = producerChip(zero, { [zero]: 7 });
    expect(chip.label).toBeNull();
    expect(chip.title).toBeNull();
  });

  it('never renders a chip for the zero-address miner case-insensitively', () => {
    const zero = '0x0000000000000000000000000000000000000000';
    const chip = producerChip(zero.toUpperCase(), { [zero]: 7 });
    expect(chip.label).toBeNull();
  });
});

// ===========================================================================
// Explorer links — §5.1/§6.4/§9 step 3. Never fabricated.
// ===========================================================================
describe('explorer links', () => {
  it('builds a block link for chain 50 (registered explorer)', () => {
    expect(explorerBaseUrl(50)).toBe('https://xdcscan.com');
    expect(explorerHost(50)).toBe('xdcscan.com');
    const link = blockExplorerLink(50, 105_550_411);
    expect(link.href).toBe('https://xdcscan.com/block/105550411');
    expect(link.ariaLabel).toContain('105,550,411');
    expect(link.ariaLabel).toContain('xdcscan.com');
  });

  it('never fabricates a link for a chain with no registered explorer (34093, 20931)', () => {
    expect(explorerBaseUrl(34093)).toBeNull();
    expect(explorerHost(34093)).toBeNull();
    expect(blockExplorerLink(34093, 202_740)).toEqual({ href: null, ariaLabel: null });

    expect(blockExplorerLink(20931, 17_802)).toEqual({ href: null, ariaLabel: null });
  });
});

// ===========================================================================
// formatUtcClock — Age <-> UTC header toggle (§5.1/§9 step 4).
// ===========================================================================
describe('formatUtcClock', () => {
  it('formats HH:MM:SS in UTC', () => {
    const ms = new Date('2026-03-04T13:05:09.000Z').getTime();
    expect(formatUtcClock(ms)).toBe('13:05:09');
  });

  it('zero-pads single-digit components', () => {
    const ms = new Date('2026-03-04T01:02:03.000Z').getTime();
    expect(formatUtcClock(ms)).toBe('01:02:03');
  });
});

// ===========================================================================
// Sanity: StatsRecentBlock type usage compiles (no runtime assertion needed —
// this just documents the shape these helpers are meant to operate on).
// ===========================================================================
describe('type sanity', () => {
  it('accepts a fully-populated StatsRecentBlock-shaped fixture', () => {
    const block: StatsRecentBlock = {
      number: 1,
      hash: '0x' + '1'.repeat(64),
      miner: '0x' + '2'.repeat(40),
      txCount: 3,
      gasUsed: 21000,
      blockTs: '2026-01-01T00:00:00.000Z',
      firstSeenAt: '2026-01-01T00:00:00.200Z',
    };
    expect(block.number).toBe(1);
  });
});

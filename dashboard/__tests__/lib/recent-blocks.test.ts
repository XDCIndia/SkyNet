/**
 * Tests for lib/recent-blocks.ts — the pure helpers backing the Recent
 * Blocks panel (#916 revamp, #936 compact redesign). This project's vitest
 * runs in 'node' (no jsdom) — same precedent as lib/stats-row.ts /
 * lib/stats-underperformance.ts.
 */
import { describe, it, expect } from 'vitest';
import {
  computeSeenLag,
  rawSeenLagSec,
  computeWindowSummary,
  formatWindowSummaryLine,
  formatTipAge,
  blockTimeMs,
  producerChip,
  blockExplorerLink,
  explorerBaseUrl,
  explorerHost,
  formatUtcClock,
  staleChainModeText,
  WAITING_FOR_BLOCKS_TEXT,
} from '@/lib/recent-blocks';
import type { StatsRecentBlock } from '@/lib/hooks/useWebSocket';

function block(overrides: Partial<StatsRecentBlock> = {}): StatsRecentBlock {
  return {
    number: 100,
    hash: '0x' + 'a'.repeat(64),
    miner: '0x' + 'b'.repeat(40),
    txCount: 0,
    gasUsed: 21000,
    blockTs: '2026-01-01T00:00:00.000Z',
    firstSeenAt: '2026-01-01T00:00:00.200Z',
    ...overrides,
  };
}

// ===========================================================================
// blockTimeMs — shared timestamp precedence (blockTs preferred, firstSeenAt
// fallback) behind the Age column, the tip line, and the window summary.
// ===========================================================================
describe('blockTimeMs', () => {
  it('prefers blockTs over firstSeenAt', () => {
    expect(blockTimeMs('2026-01-01T00:00:00.000Z', '2026-01-01T00:05:00.000Z')).toBe(
      new Date('2026-01-01T00:00:00.000Z').getTime()
    );
  });

  it('falls back to firstSeenAt when blockTs is null', () => {
    expect(blockTimeMs(null, '2026-01-01T00:05:00.000Z')).toBe(new Date('2026-01-01T00:05:00.000Z').getTime());
  });

  it('is null when both are null', () => {
    expect(blockTimeMs(null, null)).toBeNull();
  });
});

// ===========================================================================
// computeSeenLag / rawSeenLagSec — §5.1/§6.5 Seen column, tightened by #936
// step 3: ANY negative lag is clock skew, never a plausible-looking negative
// number (the −0.69s/−0.64s chains 27193/24681 that slipped through the old
// `< −1s` guard).
// ===========================================================================
describe('rawSeenLagSec', () => {
  const T0 = '2026-01-01T00:00:00.000Z';

  it('computes the signed lag in seconds', () => {
    const seen = new Date(new Date(T0).getTime() + 220).toISOString();
    expect(rawSeenLagSec(T0, seen)).toBeCloseTo(0.22, 5);
  });

  it('is negative when firstSeenAt precedes blockTs (clock skew)', () => {
    const seen = new Date(new Date(T0).getTime() - 690).toISOString();
    expect(rawSeenLagSec(T0, seen)).toBeCloseTo(-0.69, 5);
  });

  it('is null when either side is missing', () => {
    expect(rawSeenLagSec(null, T0)).toBeNull();
    expect(rawSeenLagSec(T0, null)).toBeNull();
  });
});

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

  it('never renders a negative-looking number', () => {
    const seen = new Date(new Date(T0).getTime() - 10).toISOString();
    const { text } = computeSeenLag(T0, seen);
    expect(text).not.toMatch(/^-/);
    expect(text).toBe('skew');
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
// computeWindowSummary / formatWindowSummaryLine — #936 step 1: the
// collapsed panel's replacement for 14 hidden rows.
// ===========================================================================
describe('computeWindowSummary', () => {
  const T0 = new Date('2026-01-01T00:00:00.000Z').getTime();

  function windowOf(count: number, opts: { periodMs?: number; miners?: (string | null)[] } = {}): StatsRecentBlock[] {
    const periodMs = opts.periodMs ?? 2000;
    const miners = opts.miners ?? ['0xaaa', '0xbbb', '0xccc', '0xddd'];
    const out: StatsRecentBlock[] = [];
    for (let i = 0; i < count; i++) {
      // newest first, like the real payload.
      const ts = new Date(T0 - i * periodMs).toISOString();
      out.push(
        block({
          number: 1000 - i,
          blockTs: ts,
          firstSeenAt: new Date(new Date(ts).getTime() + 100).toISOString(),
          miner: miners[i % miners.length] ?? null,
        })
      );
    }
    return out;
  }

  it('is null for an empty window', () => {
    expect(computeWindowSummary([])).toBeNull();
  });

  it('computes span, cadence, producers, and seen median/max for a healthy 15-block window (chain-747-shaped)', () => {
    const summary = computeWindowSummary(windowOf(15))!;
    expect(summary.spanText).toBe('15 blocks / 28s');
    expect(summary.cadenceText).toBe('~2.0s cadence');
    expect(summary.producersText).toBe('4 producers');
    expect(summary.seenText).toBe('seen median +0.1s, max +0.1s');
  });

  it('omits cadence (never computed from one gap) for fewer than 5 blocks, but keeps span and seen', () => {
    const summary = computeWindowSummary(windowOf(3))!;
    expect(summary.cadenceText).toBeNull();
    expect(summary.spanText).toBe('3 blocks / 4s');
    expect(summary.seenText).toContain('seen median');
  });

  it('surfaces the Seen max as a real spike, not smoothed away by the median', () => {
    const blocks = windowOf(15);
    // Inject one real spike, same shape as the measured +5.0s outlier.
    blocks[3] = { ...blocks[3]!, firstSeenAt: new Date(new Date(blocks[3]!.blockTs!).getTime() + 5000).toISOString() };
    const summary = computeWindowSummary(blocks)!;
    expect(summary.seenText).toContain('max +5.0s');
  });

  it('excludes skewed (negative-lag) rows from median/max instead of letting them poison the summary (#936 step 3)', () => {
    const blocks = windowOf(15);
    // Chain 27193/24681-shaped: firstSeenAt precedes blockTs.
    blocks[0] = { ...blocks[0]!, firstSeenAt: new Date(new Date(blocks[0]!.blockTs!).getTime() - 690).toISOString() };
    const summary = computeWindowSummary(blocks)!;
    expect(summary.seenText).not.toMatch(/max -/);
    expect(summary.seenText).toContain('excluded — clock skew');
    // The real (non-skewed) rows still produce a plausible positive median/max.
    expect(summary.seenText).toMatch(/seen median \+0\.\ds, max \+0\.\ds/);
  });

  it('reports "not measured" honestly, naming clock skew as the cause, when every row in the window is skewed', () => {
    const blocks = windowOf(6).map((b) => ({
      ...b,
      firstSeenAt: new Date(new Date(b.blockTs!).getTime() - 690).toISOString(),
    }));
    const summary = computeWindowSummary(blocks)!;
    expect(summary.seenText).toBe('seen not measured — clock skew on all 6 measured blocks');
  });

  it('reports "not measured — timestamps missing" when no row has any usable timestamp', () => {
    const blocks = windowOf(4).map((b) => ({ ...b, blockTs: null, firstSeenAt: null }));
    const summary = computeWindowSummary(blocks)!;
    expect(summary.seenText).toBe('seen not measured — block or ingest timestamps missing');
    expect(summary.spanText).toBe('4 blocks');
    expect(summary.cadenceText).toBeNull();
  });

  it('omits the producers segment (never "0 producers") when no block reports a miner', () => {
    const blocks = windowOf(6, { miners: [null] });
    const summary = computeWindowSummary(blocks)!;
    expect(summary.producersText).toBeNull();
  });
});

describe('formatWindowSummaryLine', () => {
  it('joins present parts with " · ", skipping null segments', () => {
    const line = formatWindowSummaryLine({
      spanText: '15 blocks / 30s',
      cadenceText: '~2.0s cadence',
      producersText: '4 producers',
      seenText: 'seen median +0.2s, max +5.0s',
    });
    expect(line).toBe('15 blocks / 30s · ~2.0s cadence · 4 producers · seen median +0.2s, max +5.0s');
  });

  it('drops a null cadence segment cleanly (no stray separator)', () => {
    const line = formatWindowSummaryLine({
      spanText: '3 blocks / 6s',
      cadenceText: null,
      producersText: '2 producers',
      seenText: 'seen median +0.2s, max +0.4s',
    });
    expect(line).toBe('3 blocks / 6s · 2 producers · seen median +0.2s, max +0.4s');
  });
});

// ===========================================================================
// formatTipAge — the collapsed tip line's sentence-style age ("2s ago"),
// distinct from the table cell's bare "2s".
// ===========================================================================
describe('formatTipAge', () => {
  const T0 = '2026-01-01T00:00:00.000Z';

  it('renders relative age with an "ago" suffix', () => {
    const now = new Date(T0).getTime() + 2000;
    expect(formatTipAge(T0, null, now, false)).toBe('2s ago');
  });

  it('renders the bare UTC clock (no "ago") when the UTC toggle is on', () => {
    const now = new Date(T0).getTime() + 2000;
    expect(formatTipAge(T0, null, now, true)).toBe('00:00:00');
  });

  it('is — when neither timestamp is present', () => {
    expect(formatTipAge(null, null, Date.now(), false)).toBe('—');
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
// Shared absent/stalled copy — #936 step 4: one definition reused by
// RecentBlocks.tsx (chain mode) and ChainBoard.tsx (board row expansion).
// ===========================================================================
describe('shared absent-state copy', () => {
  it('staleChainModeText names the chain and states the cause, never a generic apology', () => {
    const text = staleChainModeText('XDC Devnet');
    expect(text).toContain('XDC Devnet');
    expect(text).toContain('last hour');
    expect(text.toLowerCase()).not.toContain('not available');
    expect(text.toLowerCase()).not.toContain('no data');
  });

  it('WAITING_FOR_BLOCKS_TEXT never claims a stalled chain', () => {
    expect(WAITING_FOR_BLOCKS_TEXT).toContain('waiting');
  });
});

// ===========================================================================
// Sanity: StatsRecentBlock type usage compiles (no runtime assertion needed —
// this just documents the shape these helpers are meant to operate on).
// ===========================================================================
describe('type sanity', () => {
  it('accepts a fully-populated StatsRecentBlock-shaped fixture', () => {
    const b: StatsRecentBlock = {
      number: 1,
      hash: '0x' + '1'.repeat(64),
      miner: '0x' + '2'.repeat(40),
      txCount: 3,
      gasUsed: 21000,
      blockTs: '2026-01-01T00:00:00.000Z',
      firstSeenAt: '2026-01-01T00:00:00.200Z',
    };
    expect(b.number).toBe(1);
  });
});

/**
 * Tests for lib/stats-row.ts — the pure helpers backing the /stats phase-1
 * revamp (#912 sealing tri-state, #913 de-duplication/coinbase/producer).
 */
import { describe, it, expect } from 'vitest';
import {
  sealingStatus,
  committedLag,
  coinbaseShareCounts,
  coinbaseShareCountsByChain,
  groupNodesByChain,
  medianGasPrice,
  uniformCountry,
  latestProducerByChain,
  matchesLatestProducer,
  coinbaseDisplay,
  NO_COINBASE_REASON,
  deriveNodeRole,
  FOLLOWER_REASON,
  nodeRoleCopy,
  NO_ETHERBASE_UNKNOWN_REASON,
  syncFlagsOf,
  syncInfoLabel,
  syncInfoTitle,
  buildClientSyncMatrix,
} from '@/lib/stats-row';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

// ===========================================================================
// #912 — sealingStatus: the actual fix under test. NULL must render as
// unknown, never as "not sealing" (the old ternary's silent collapse).
// ===========================================================================
describe('sealingStatus (#912)', () => {
  it('is measured true when mining is true', () => {
    const s = sealingStatus({ mining: true });
    expect(s.measured).toBe(true);
    expect(s.value).toBe(true);
  });

  it('is measured false when mining is false (a real "not sealing" report)', () => {
    const s = sealingStatus({ mining: false });
    expect(s.measured).toBe(true);
    expect(s.value).toBe(false);
  });

  it('is unmeasured — NOT false, NOT "Follower" — when mining is null', () => {
    const s = sealingStatus({ mining: null });
    expect(s.measured).toBe(false);
    expect(s.value).toBeNull();
    if (!s.measured) {
      expect(s.reason).toBeTruthy();
      expect(typeof s.reason).toBe('string');
    }
  });

  it('never returns measured:true for a null value under any circumstance', () => {
    // The regression this guards: a future refactor accidentally reverting
    // to `Boolean(node.mining)`-style coercion, which would make this
    // measured:true with value:false instead of unmeasured.
    const s = sealingStatus({ mining: null });
    expect(s).not.toMatchObject({ measured: true });
  });
});

describe('committedLag', () => {
  it('computes blockNumber minus lastCommitted.number', () => {
    expect(committedLag({ blockNumber: 105, lastCommitted: { number: 100, round: 1, hash: null } })).toBe(5);
  });

  it('is null when blockNumber is missing', () => {
    expect(committedLag({ blockNumber: null, lastCommitted: { number: 100, round: 1, hash: null } })).toBeNull();
  });

  it('is null when lastCommitted is null (never fabricates 0)', () => {
    expect(committedLag({ blockNumber: 105, lastCommitted: null })).toBeNull();
  });

  it('is null when lastCommitted.number is null', () => {
    expect(committedLag({ blockNumber: 105, lastCommitted: { number: null, round: null, hash: null } })).toBeNull();
  });

  it('clamps a momentary negative (committed ahead of tip) to 0, never negative', () => {
    expect(committedLag({ blockNumber: 100, lastCommitted: { number: 105, round: 1, hash: null } })).toBe(0);
  });

  it('is 0 when fully caught up', () => {
    expect(committedLag({ blockNumber: 100, lastCommitted: { number: 100, round: 1, hash: null } })).toBe(0);
  });
});

describe('syncFlagsOf / syncInfoLabel (#1251 minimal sync mode)', () => {
  it('reports minimal sync mode from explicit field', () => {
    expect(syncFlagsOf({ syncMode: 'minimal', gcMode: 'full', stateScheme: 'path' })).toEqual({
      syncMode: 'minimal',
      gcMode: 'full',
      stateScheme: 'path',
    });
    // syncInfoLabel hides gcMode 'full' (keeps output compact), but keeps the mode.
    expect(syncInfoLabel({ syncMode: 'minimal', gcMode: 'full', stateScheme: 'path' })).toBe('minimal · path');
    expect(syncInfoTitle({ syncMode: 'minimal', gcMode: 'full', stateScheme: 'path' })).toContain('sync mode: minimal');
  });

  it('falls back to minimal token in node name when field missing', () => {
    expect(syncFlagsOf({ name: 'xdc-mainnet-minimal-node1' }).syncMode).toBe('minimal');
  });

  it('keeps existing modes working', () => {
    expect(syncFlagsOf({ syncMode: 'full' }).syncMode).toBe('full');
    expect(syncFlagsOf({ syncMode: 'snap' }).syncMode).toBe('snap');
    expect(syncFlagsOf({ syncMode: 'fast' }).syncMode).toBe('fast');
  });
});

describe('buildClientSyncMatrix (#1251 minimal)', () => {
  it('includes minimal in canonical column order and groups nodes', () => {
    const matrix = buildClientSyncMatrix([
      { name: 'n-min', clientType: 'geth', clientVersion: 'XDC/v1.6.0', syncMode: 'minimal', stateScheme: 'path', dbChaindataSize: 10, lastHeartbeat: '2026-12-09T00:00:00Z' },
      { name: 'n-snap', clientType: 'geth', clientVersion: 'XDC/v1.6.0', syncMode: 'snap', stateScheme: 'path', dbChaindataSize: 20, lastHeartbeat: '2026-12-09T00:00:00Z' },
      { name: 'n-full', clientType: 'geth', clientVersion: 'XDC/v1.6.0', syncMode: 'full', stateScheme: 'hash', dbChaindataSize: 30, lastHeartbeat: '2026-12-09T00:00:00Z' },
    ], Date.parse('2026-12-09T00:05:00Z'));
    expect(matrix.columns.map((c) => c.key)).toEqual(['minimal · path', 'snap · path', 'full · hash']);
    expect(matrix.rows).toHaveLength(1);
    const row = matrix.rows[0]!;
    expect(row.cells[0]!.count).toBe(1);
    expect(row.cells[0]!.members[0]!.name).toBe('n-min');
  });
});

describe('coinbaseShareCounts', () => {
  it('counts how many nodes share each coinbase — the chain 20931 shape (8/2/1)', () => {
    const nodes = [
      ...Array.from({ length: 8 }, () => ({ coinbase: '0xshared' })),
      ...Array.from({ length: 2 }, () => ({ coinbase: '0xpair' })),
      { coinbase: '0xsolo' },
    ];
    const counts = coinbaseShareCounts(nodes);
    expect(counts.get('0xshared')).toBe(8);
    expect(counts.get('0xpair')).toBe(2);
    expect(counts.get('0xsolo')).toBe(1);
  });

  it('ignores null coinbases entirely (never counted as a group)', () => {
    const counts = coinbaseShareCounts([{ coinbase: null }, { coinbase: null }, { coinbase: '0xa' }]);
    expect(counts.size).toBe(1);
    expect(counts.get('0xa')).toBe(1);
  });

  // #935 — chain 747's measured shape: 37 nodes / 5 reported coinbases, 7 of
  // which are the zero address. "7 nodes share the absence of a coinbase"
  // must never be a group.
  it('excludes the zero address entirely — never counted as a shared group', () => {
    const counts = coinbaseShareCounts([
      ...Array.from({ length: 7 }, () => ({ coinbase: ZERO_ADDRESS })),
      ...Array.from({ length: 15 }, () => ({ coinbase: '0x476ad27b00ab81391abf28d1df1e874880790763' })),
    ]);
    expect(counts.has(ZERO_ADDRESS)).toBe(false);
    expect(counts.get('0x476ad27b00ab81391abf28d1df1e874880790763')).toBe(15);
  });

  it('excludes the zero address case-insensitively', () => {
    const counts = coinbaseShareCounts([{ coinbase: ZERO_ADDRESS.toUpperCase() }, { coinbase: ZERO_ADDRESS.toUpperCase() }]);
    expect(counts.size).toBe(0);
  });
});

describe('coinbaseDisplay (#935 — "no coinbase configured")', () => {
  it('is "configured" for a real, non-zero address', () => {
    const d = coinbaseDisplay({ coinbase: '0x476ad27b00ab81391abf28d1df1e874880790763' });
    expect(d.state).toBe('configured');
    if (d.state === 'configured') {
      expect(d.address).toBe('0x476ad27b00ab81391abf28d1df1e874880790763');
    }
  });

  it('is "not_configured" (never "configured", never a raw address) for the zero address', () => {
    const d = coinbaseDisplay({ coinbase: ZERO_ADDRESS });
    expect(d.state).toBe('not_configured');
  });

  it('is "not_configured" case-insensitively', () => {
    expect(coinbaseDisplay({ coinbase: ZERO_ADDRESS.toUpperCase() }).state).toBe('not_configured');
  });

  it('is "unknown" (distinct from "not_configured") when no coinbase field was reported at all', () => {
    expect(coinbaseDisplay({ coinbase: null }).state).toBe('unknown');
  });

  it('NO_COINBASE_REASON names the actual cause, never "not available"/"no data" wording', () => {
    expect(NO_COINBASE_REASON.toLowerCase()).not.toContain('not available');
    expect(NO_COINBASE_REASON.toLowerCase()).not.toContain('no data');
    expect(NO_COINBASE_REASON).toContain('etherbase');
  });
});

// ===========================================================================
// #916 Recent Blocks Producer chip: coinbaseShareCountsByChain reuses
// coinbaseShareCounts per chain rather than duplicating it, and lower-cases
// keys for the chip's case-insensitive match.
// ===========================================================================
describe('coinbaseShareCountsByChain', () => {
  it('scopes counts per chain — a cross-chain coinbase collision never inflates either chain', () => {
    const nodes = [
      { chainId: 50, coinbase: '0xSAME' },
      { chainId: 50, coinbase: '0xSAME' },
      { chainId: 51, coinbase: '0xsame' },
    ];
    const byChain = coinbaseShareCountsByChain(nodes);
    expect(byChain[50]!['0xsame']).toBe(2);
    expect(byChain[51]!['0xsame']).toBe(1);
  });

  it('lower-cases keys for case-insensitive lookup', () => {
    const byChain = coinbaseShareCountsByChain([{ chainId: 20931, coinbase: '0xABCDEF' }]);
    expect(byChain[20931]).toEqual({ '0xabcdef': 1 });
  });

  it('excludes null chainId nodes and null coinbases', () => {
    const byChain = coinbaseShareCountsByChain([
      { chainId: null, coinbase: '0xa' },
      { chainId: 50, coinbase: null },
    ]);
    expect(byChain[50]).toEqual({});
    expect(Object.keys(byChain)).toEqual(['50']);
  });

  it('returns an empty object for an empty node list', () => {
    expect(coinbaseShareCountsByChain([])).toEqual({});
  });

  // #935 — the same exclusion coinbaseShareCounts enforces must survive the
  // per-chain grouping this function layers on top (used by both
  // StatsNodeTable's ×N badge and the Recent Blocks producer chip).
  it('excludes the zero address from every chain\'s counts', () => {
    const byChain = coinbaseShareCountsByChain([
      { chainId: 747, coinbase: ZERO_ADDRESS },
      { chainId: 747, coinbase: ZERO_ADDRESS },
      { chainId: 747, coinbase: '0x476ad27b00ab81391abf28d1df1e874880790763' },
    ]);
    expect(byChain[747]![ZERO_ADDRESS]).toBeUndefined();
    expect(byChain[747]!['0x476ad27b00ab81391abf28d1df1e874880790763']).toBe(1);
  });
});

describe('groupNodesByChain', () => {
  it('groups all of a chain\'s nodes together even when interleaved with another chain', () => {
    // The realistic 'all'-mode shape: nodes sorted by blockNumber desc across
    // chains, so chain A and chain B rows interleave.
    const nodes = [
      { chainId: 50, name: 'a1' },
      { chainId: 51, name: 'b1' },
      { chainId: 50, name: 'a2' },
      { chainId: 51, name: 'b2' },
    ];
    const groups = groupNodesByChain(nodes);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual({ chainId: 50, nodes: [{ chainId: 50, name: 'a1' }, { chainId: 50, name: 'a2' }] });
    expect(groups[1]).toEqual({ chainId: 51, nodes: [{ chainId: 51, name: 'b1' }, { chainId: 51, name: 'b2' }] });
  });

  it('orders groups by first appearance in the input list', () => {
    const nodes = [
      { chainId: 51, name: 'b1' },
      { chainId: 50, name: 'a1' },
    ];
    const groups = groupNodesByChain(nodes);
    expect(groups.map((g) => g.chainId)).toEqual([51, 50]);
  });

  it('gives a single-chain list exactly one group (the ?net=X common case)', () => {
    const nodes = Array.from({ length: 11 }, (_, i) => ({ chainId: 20931, name: `n${i}` }));
    const groups = groupNodesByChain(nodes);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.chainId).toBe(20931);
    expect(groups[0]!.nodes).toHaveLength(11);
  });

  it('treats null chainId as its own group', () => {
    const nodes = [{ chainId: null, name: 'x' }, { chainId: 50, name: 'a' }, { chainId: null, name: 'y' }];
    const groups = groupNodesByChain(nodes);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual({ chainId: null, nodes: [{ chainId: null, name: 'x' }, { chainId: null, name: 'y' }] });
  });
});

describe('medianGasPrice', () => {
  it('computes the median over reported values, odd count', () => {
    const r = medianGasPrice([{ gasPrice: 1 }, { gasPrice: 1000 }, { gasPrice: 1000000 }]);
    expect(r.measured).toBe(true);
    expect(r.value).toBe(1000);
  });

  it('computes the median over reported values, even count (average of the middle two)', () => {
    const r = medianGasPrice([{ gasPrice: 0 }, { gasPrice: 0 }, { gasPrice: 0 }, { gasPrice: 1000000 }]);
    expect(r.measured).toBe(true);
    expect(r.value).toBe(0);
  });

  it('excludes non-reporting nodes from the calculation rather than counting them as 0', () => {
    const withNulls = medianGasPrice([{ gasPrice: null }, { gasPrice: null }, { gasPrice: 500 }]);
    const allReported = medianGasPrice([{ gasPrice: 500 }]);
    expect(withNulls.value).toBe(allReported.value);
  });

  it('is unmeasured — never a fabricated 0 — when nothing on the chain reports gas price', () => {
    const r = medianGasPrice([{ gasPrice: null }, { gasPrice: null }]);
    expect(r.measured).toBe(false);
    expect(r.value).toBeNull();
    if (!r.measured) expect(r.reason).toBeTruthy();
  });
});

describe('uniformCountry', () => {
  it('is measured when every reporting node agrees (chain 20931: 11/11 FI)', () => {
    const nodes = Array.from({ length: 11 }, () => ({ country: 'FI' }));
    const r = uniformCountry(nodes);
    expect(r).toEqual({ measured: true, value: 'FI' });
  });

  it('is unmeasured (not "mixed") when countries disagree — the chain 5151 shape (DE/FI/IN)', () => {
    const nodes = [{ country: 'DE' }, ...Array.from({ length: 9 }, () => ({ country: 'FI' })), { country: 'IN' }, { country: 'IN' }];
    const r = uniformCountry(nodes);
    expect(r.measured).toBe(false);
    if (!r.measured) expect(r.reason).toMatch(/different/i);
  });

  it('ignores non-reporting nodes rather than treating null as a disagreement', () => {
    const nodes = [{ country: 'FI' }, { country: null }, { country: 'FI' }];
    const r = uniformCountry(nodes);
    expect(r).toEqual({ measured: true, value: 'FI' });
  });

  it('is unmeasured when no node on the chain reports a location at all', () => {
    const r = uniformCountry([{ country: null }, { country: null }]);
    expect(r.measured).toBe(false);
  });
});

describe('latestProducerByChain (#913 deliverable 4)', () => {
  it('takes the first (newest) entry per chain from the recent-blocks ticker', () => {
    const recent = {
      '20931': [
        { number: 16382, hash: null, miner: '0xnewest', txCount: null, gasUsed: null, blockTs: null, firstSeenAt: null },
        { number: 16381, hash: null, miner: '0xolder', txCount: null, gasUsed: null, blockTs: null, firstSeenAt: null },
      ],
    };
    expect(latestProducerByChain(recent)).toEqual({ 20931: '0xnewest' });
  });

  it('is null for a chain with an empty recent-blocks array, never throws', () => {
    expect(latestProducerByChain({ '50': [] })).toEqual({ 50: null });
  });

  it('degrades to an empty map when the blocks channel has not delivered yet', () => {
    expect(latestProducerByChain(null)).toEqual({});
    expect(latestProducerByChain(undefined)).toEqual({});
  });
});

describe('matchesLatestProducer', () => {
  it('matches case-insensitively', () => {
    expect(matchesLatestProducer({ coinbase: '0xABC' }, '0xabc')).toBe(true);
  });

  it('never matches when the node has no coinbase', () => {
    expect(matchesLatestProducer({ coinbase: null }, '0xabc')).toBe(false);
  });

  it('never matches when the chain has no observed producer yet', () => {
    expect(matchesLatestProducer({ coinbase: '0xabc' }, null)).toBe(false);
    expect(matchesLatestProducer({ coinbase: '0xabc' }, undefined)).toBe(false);
  });

  it('does not match unrelated addresses', () => {
    expect(matchesLatestProducer({ coinbase: '0xabc' }, '0xdef')).toBe(false);
  });

  // #935 defence-in-depth — see coinbaseDisplay's doc comment: a zero-address
  // coinbase means "no etherbase configured" and must never read as a match.
  it('never matches when the node\'s coinbase is the zero address', () => {
    expect(matchesLatestProducer({ coinbase: ZERO_ADDRESS }, '0xabc')).toBe(false);
  });

  it('never matches when the reported latest producer is the zero address', () => {
    expect(matchesLatestProducer({ coinbase: '0xabc' }, ZERO_ADDRESS)).toBe(false);
  });

  it('never matches two zero addresses against each other', () => {
    expect(matchesLatestProducer({ coinbase: ZERO_ADDRESS }, ZERO_ADDRESS)).toBe(false);
  });
});

// ===========================================================================
// #942 part 1 / #946 — deriveNodeRole. The non-negotiable fixture: chain 747
// has 11 live nodes sharing ONE producer coinbase, and this must NEVER
// collapse to "11 sealing validators". #946 replaced the ORIGINAL basis
// (self-reported `mining`) with OBSERVED recency + how many live monitored
// nodes carry the coinbase — so the 11-sharer fixture now proves the
// stronger claim the issue actually requires: when N (>1) nodes share a
// currently-producing coinbase, ALL N read `sealing_ambiguous` and ZERO read
// `sealing_validator` — never one, never all eleven.
// ===========================================================================
describe('deriveNodeRole (#942 part 1, revised #946)', () => {
  const PRODUCER = '0x951312719a8a501336ddd0fd2fdf4cd199733157';
  const producers = new Set([PRODUCER]);
  const AGREE = { measured: true as const, value: false };
  const NOW = 1_000_000;

  const sealingOne = { state: 'sealing' as const, lastBlockNumber: 100, ageSeconds: 5 };
  const sealingAmbiguous11 = { state: 'ambiguous' as const, nodeCount: 11, lastBlockNumber: 100, ageSeconds: 5 };
  const notSealing = { state: 'not_sealing' as const, lastBlockNumber: 90, ageSeconds: 900, windowSeconds: 400, toleranceTurns: 4 };
  const unmeasuredSealing = { state: 'unmeasured' as const, reason: 'no measured block period for this chain' };

  it('CRITICAL: 11 nodes sharing one currently-sealing producer coinbase must ALL resolve to sealing_ambiguous, NONE to sealing_validator', () => {
    const nodes = Array.from({ length: 11 }, () => ({ coinbase: PRODUCER, mining: false }));
    const roles = nodes.map((n) => deriveNodeRole(n, 'geth', producers, sealingAmbiguous11));
    expect(roles.filter((r) => r.state === 'sealing_validator')).toHaveLength(0); // NOT 1, NOT 11 — the exact defect class this issue exists to prevent.
    expect(roles.filter((r) => r.state === 'sealing_ambiguous')).toHaveLength(11);
  });

  it('producer coinbase + sealing state "sealing" (exactly 1 node carries it) -> sealing_validator, with block/age', () => {
    const role = deriveNodeRole({ coinbase: PRODUCER, mining: null }, 'geth', producers, sealingOne);
    expect(role).toEqual({
      state: 'sealing_validator',
      lastBlockNumber: 100,
      ageSeconds: 5,
      selfReportedMining: { measured: false, value: null, reason: expect.any(String) },
    });
  });

  it('producer coinbase + sealing state "ambiguous" -> sealing_ambiguous, with nodeCount/block/age', () => {
    const role = deriveNodeRole({ coinbase: PRODUCER, mining: false }, 'geth', producers, sealingAmbiguous11);
    expect(role).toEqual({
      state: 'sealing_ambiguous',
      nodeCount: 11,
      lastBlockNumber: 100,
      ageSeconds: 5,
      selfReportedMining: AGREE,
    });
  });

  it('producer coinbase + sealing state "not_sealing" -> validator_not_sealing, with window/tolerance', () => {
    const role = deriveNodeRole({ coinbase: PRODUCER, mining: false }, 'geth', producers, notSealing);
    expect(role).toEqual({
      state: 'validator_not_sealing',
      lastBlockNumber: 90,
      ageSeconds: 900,
      windowSeconds: 400,
      toleranceTurns: 4,
      selfReportedMining: AGREE,
    });
  });

  it('producer coinbase + sealing state "unmeasured" -> validator_sealing_unmeasured, naming the reason (never "not sealing")', () => {
    const role = deriveNodeRole({ coinbase: PRODUCER, mining: true }, 'geth', producers, unmeasuredSealing);
    expect(role).toEqual({ state: 'validator_sealing_unmeasured', reason: unmeasuredSealing.reason });
  });

  it('producer coinbase + no sealing data passed at all -> follower, never a fabricated sealing claim', () => {
    expect(deriveNodeRole({ coinbase: PRODUCER, mining: true }, 'geth', producers, null)).toEqual({ state: 'follower' });
    expect(deriveNodeRole({ coinbase: PRODUCER, mining: true }, 'geth', producers, undefined)).toEqual({
      state: 'follower',
    });
  });

  it('non-producer coinbase -> follower, regardless of sealing state passed', () => {
    expect(
      deriveNodeRole(
        { coinbase: '0xdeadbeef00000000000000000000000000dead', mining: true },
        'geth',
        producers,
        sealingOne
      )
    ).toEqual({ state: 'follower' });
  });

  it('no coinbase reported -> no_etherbase', () => {
    expect(deriveNodeRole({ coinbase: null, mining: true }, 'geth', producers, sealingOne)).toEqual({
      state: 'no_etherbase',
    });
  });

  it('zero-address coinbase -> no_etherbase (#935 reuse, not a distinct third "empty" state)', () => {
    expect(deriveNodeRole({ coinbase: ZERO_ADDRESS, mining: true }, 'geth', producers, sealingOne)).toEqual({
      state: 'no_etherbase',
    });
  });

  it('no producer-address data at all (route not resolved / chain has nothing observable) -> follower, never a fabricated sealing claim', () => {
    expect(deriveNodeRole({ coinbase: PRODUCER, mining: true }, 'geth', null, sealingOne)).toEqual({
      state: 'follower',
    });
    expect(deriveNodeRole({ coinbase: PRODUCER, mining: true }, 'geth', undefined, sealingOne)).toEqual({
      state: 'follower',
    });
  });

  it('matches the producer set case-insensitively', () => {
    const role = deriveNodeRole({ coinbase: PRODUCER.toUpperCase(), mining: null }, 'geth', producers, sealingOne);
    expect(role.state).toBe('sealing_validator');
  });

  it('FOLLOWER_REASON never uses the rejected "not available"/"no data" wording', () => {
    expect(FOLLOWER_REASON.toLowerCase()).not.toContain('not available');
    expect(FOLLOWER_REASON.toLowerCase()).not.toContain('no data');
  });

  // NOW is unused directly by deriveNodeRole (the caller resolves ageSeconds
  // before calling it) — retained as a fixture constant so future tests
  // adding a nowMs-driven case have a single obvious value to reuse.
  void NOW;
});

describe('nodeRoleCopy (#942 part 1, revised #946) — one place for badge + detail text, all 6 states', () => {
  const AGREE = { measured: true as const, value: true };
  const DISAGREE = { measured: true as const, value: false };
  const UNREPORTED = { measured: false as const, value: null, reason: 'node did not report a mining/sealing status' };

  it('sealing_validator — names the block and age, and agreement with self-report', () => {
    const { badge, detail } = nodeRoleCopy(
      { state: 'sealing_validator', lastBlockNumber: 105_582_952, ageSeconds: 8, selfReportedMining: AGREE },
      { state: 'configured', address: '0xabc' }
    );
    expect(badge).toBe('Validator (sealing)');
    expect(detail).toContain('105,582,952');
    expect(detail.toLowerCase()).toContain('sealing right now');
    expect(detail.toLowerCase()).toContain('agrees');
  });

  it('sealing_validator — flags a disagreement with self-reported mining as informative, never overriding the verdict', () => {
    const { detail } = nodeRoleCopy(
      { state: 'sealing_validator', lastBlockNumber: 1, ageSeconds: 1, selfReportedMining: DISAGREE },
      { state: 'configured', address: '0xabc' }
    );
    expect(detail.toUpperCase()).toContain('DISAGREES');
  });

  it('sealing_ambiguous — states the address is sealing AND that the instance cannot be determined, names N', () => {
    const { badge, detail } = nodeRoleCopy(
      { state: 'sealing_ambiguous', nodeCount: 11, lastBlockNumber: 240_562, ageSeconds: 2, selfReportedMining: UNREPORTED },
      { state: 'configured', address: '0xabc' }
    );
    expect(badge).toContain('11');
    expect(detail).toContain('11');
    expect(detail.toLowerCase()).toContain('cannot be determined');
  });

  it('validator_not_sealing — names the block/age AND the expected window + tolerance', () => {
    const { badge, detail } = nodeRoleCopy(
      {
        state: 'validator_not_sealing',
        lastBlockNumber: 22_340,
        ageSeconds: 900,
        windowSeconds: 400,
        toleranceTurns: 4,
        selfReportedMining: AGREE,
      },
      { state: 'configured', address: '0xabc' }
    );
    expect(badge).toBe('Validator address (not sealing)');
    expect(detail).toContain('#935');
    expect(detail.toLowerCase()).toContain('window');
  });

  it('validator_sealing_unmeasured — names the reason, never renders as "not sealing"', () => {
    const { badge, detail } = nodeRoleCopy(
      { state: 'validator_sealing_unmeasured', reason: 'no measured block period for this chain' },
      { state: 'configured', address: '0xabc' }
    );
    expect(badge.toLowerCase()).toContain('unmeasured');
    expect(detail).toContain('no measured block period for this chain');
    expect(detail.toLowerCase()).not.toContain('not sealing');
  });

  it('follower — reuses FOLLOWER_REASON verbatim', () => {
    const { badge, detail } = nodeRoleCopy({ state: 'follower' }, { state: 'configured', address: '0xabc' });
    expect(badge).toBe('Follower');
    expect(detail).toBe(FOLLOWER_REASON);
  });

  it('no_etherbase — reuses NO_COINBASE_REASON for the zero-address case', () => {
    const { detail } = nodeRoleCopy({ state: 'no_etherbase' }, { state: 'not_configured' });
    expect(detail).toBe(NO_COINBASE_REASON);
  });

  it('no_etherbase — uses NO_ETHERBASE_UNKNOWN_REASON when no coinbase was reported at all', () => {
    const { detail } = nodeRoleCopy({ state: 'no_etherbase' }, { state: 'unknown' });
    expect(detail).toBe(NO_ETHERBASE_UNKNOWN_REASON);
  });
});

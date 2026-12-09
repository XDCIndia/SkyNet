/**
 * Tests for components/stats/StatsNodeTable.
 *
 * The dashboard vitest environment is 'node', so these tests use
 * react-dom/server renderToString to assert the initial rendered markup.
 * Interactive behaviour (paging, row expand/collapse) is covered via pure
 * helpers extracted into lib/stats-row.ts and this file's pagination
 * helpers — see paginateNodes/listIdentityChanged/clampPage below, and
 * __tests__/lib/stats-row.test.ts for sealingStatus/committedLag/
 * coinbaseShareCounts/groupNodesByChain/medianGasPrice/uniformCountry/
 * latestProducerByChain/matchesLatestProducer.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import StatsNodeTable, {
  paginateNodes,
  networkConsistency,
  listIdentityChanged,
  clampPage,
  resolveNodeVerdict,
  resolveDisplayBehind,
  effectiveListIdentity,
} from '@/components/stats/StatsNodeTable';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import type { ChainVerdictContext, NodeVerdict } from '@/lib/stats-underperformance';
import { measuredValue, unmeasured } from '@/lib/measured-contract';

function makeNode(overrides: Partial<StatsNode> = {}): StatsNode {
  return {
    name: 'node-a',
    chainId: 50,
    network: 'mainnet',
    ip: '1.2.3.4',
    coinbase: null,
    clientType: 'geth',
    clientVersion: null,
    blockNumber: 100,
    blockHash: null,
    peers: 10,
    pending: 2,
    gasPrice: null,
    latencyMs: 42,
    active: true,
    syncing: false,
    mining: true,
    uptimePercent: 99,
    propagationMs: 300,
    lastCommitted: null,
    lat: null,
    lng: null,
    country: null,
    ...overrides,
  };
}

describe('paginateNodes', () => {
  it('returns the first page by default', () => {
    const items = [makeNode({ name: 'a' }), makeNode({ name: 'b' }), makeNode({ name: 'c' })];
    expect(paginateNodes(items, 1, 2)).toHaveLength(2);
    expect(paginateNodes(items, 1, 2)[0]!.name).toBe('a');
    expect(paginateNodes(items, 1, 2)[1]!.name).toBe('b');
  });

  it('advances to later pages', () => {
    const items = [makeNode({ name: 'a' }), makeNode({ name: 'b' }), makeNode({ name: 'c' })];
    expect(paginateNodes(items, 2, 2)).toHaveLength(1);
    expect(paginateNodes(items, 2, 2)[0]!.name).toBe('c');
  });

  it('returns the full list when pageSize is non-positive', () => {
    const items = [makeNode(), makeNode({ name: 'b' })];
    expect(paginateNodes(items, 1, 0)).toHaveLength(2);
    expect(paginateNodes(items, 1, -1)).toHaveLength(2);
  });
});

/**
 * #872: pagination auto-reverted to page 1 within seconds of clicking Next,
 * because the page-reset effect was keyed on the `nodes` prop itself —
 * useWebSocket replaces that array wholesale on every ~10s broadcast even
 * when the same rows come back, so the effect fired on every routine
 * telemetry push and page 3+ was never reachable.
 *
 * The fix keys the reset decision on `listIdentityChanged` (list identity —
 * the selected chain filter and page size — never row count or the `nodes`
 * reference) and handles a genuinely shrinking list separately via
 * `clampPage`. Both are pure functions extracted from StatsNodeTable's two
 * pagination effects, tested directly here per this project's no-jsdom
 * precedent (see paginateNodes above).
 */
describe('listIdentityChanged (#872)', () => {
  it('is false for a telemetry refresh that keeps the same chain filter and page size', () => {
    expect(listIdentityChanged({ listId: 'all', pageSize: 25 }, { listId: 'all', pageSize: 25 })).toBe(false);
    expect(listIdentityChanged({ listId: 51, pageSize: 25 }, { listId: 51, pageSize: 25 })).toBe(false);
  });

  it('is true when the chain filter (?net=) changes', () => {
    expect(listIdentityChanged({ listId: 'all', pageSize: 25 }, { listId: 51, pageSize: 25 })).toBe(true);
    expect(listIdentityChanged({ listId: 50, pageSize: 25 }, { listId: 51, pageSize: 25 })).toBe(true);
  });

  it('is true when pageSize changes', () => {
    expect(listIdentityChanged({ listId: 'all', pageSize: 25 }, { listId: 'all', pageSize: 50 })).toBe(true);
  });

  it('is false when only the row count would have changed (row count is not part of the identity)', () => {
    expect(listIdentityChanged({ listId: 'all', pageSize: 25 }, { listId: 'all', pageSize: 25 })).toBe(false);
  });
});

describe('clampPage (#872)', () => {
  it('leaves an in-range page untouched', () => {
    expect(clampPage(2, 3)).toBe(2);
  });

  it('clamps down to the last valid page when the list shrinks', () => {
    expect(clampPage(3, 2)).toBe(2);
  });

  it('never returns less than page 1, even for a totalPages of 0', () => {
    expect(clampPage(1, 0)).toBe(1);
    expect(clampPage(5, 0)).toBe(1);
  });
});

describe('StatsNodeTable pagination', () => {
  it('renders pagination controls when nodes exceed the page size', () => {
    const nodes = Array.from({ length: 30 }, (_, i) => makeNode({ name: `node-${i}`, blockNumber: 200 - i }));
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toMatch(/Page\s*<!--\s*-->\s*1/);
    expect(html).toContain('Next');
    expect(html).toContain('1<!-- -->–<!-- -->25<!-- --> of <!-- -->30<!-- --> nodes');
  });

  it('does not render pagination controls when nodes fit on one page', () => {
    const nodes = Array.from({ length: 10 }, (_, i) => makeNode({ name: `node-${i}` }));
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('Page 1');
    expect(html).not.toContain('Next');
  });

  it('#872: accepts an explicit listId (chain filter identity) and still renders normally', () => {
    const nodes = Array.from({ length: 30 }, (_, i) => makeNode({ name: `node-${i}`, blockNumber: 200 - i }));
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} listId={51} />);
    expect(html).toMatch(/Page\s*<!--\s*-->\s*1/);
  });

  it('renders the first page of row numbers', () => {
    const nodes = Array.from({ length: 30 }, (_, i) => makeNode({ name: `node-${i}`, blockNumber: 200 - i }));
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('>1<');
    expect(html).toContain('>25<');
    expect(html).not.toContain('>26<');
  });
});

describe('NodeSourceBadge (#888)', () => {
  it('labels an agent-managed node "Managed"', () => {
    const nodes = [makeNode({ name: 'agent-node', hasApiKey: true })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Managed');
    expect(html).toContain('Agent-managed');
  });

  it('labels an ethstats-discovered peer "Peer" — never 0/blank for the classification itself', () => {
    const nodes = [makeNode({ name: 'peer-node', hasApiKey: false })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Peer');
    expect(html).toContain('Ethstats-discovered peer');
  });

  it('treats a missing hasApiKey (payloads predating the field) as a peer, not managed', () => {
    const nodes = [makeNode({ name: 'legacy-node' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Peer');
  });

  it('a peer keeps its real, non-agent-only telemetry values — badging is labelling, not filtering', () => {
    const nodes = [
      makeNode({ name: 'peer-with-data', hasApiKey: false, peers: 37, latencyMs: 88, blockNumber: 555 }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    // Real ethstats-sourced values must still render, not '—'.
    expect(html).toContain('>37<');
    expect(html).toContain('88ms');
    expect(html).toContain('555');
  });

  it('a managed node also shows its real telemetry values (badge does not gate ordinary columns)', () => {
    const nodes = [makeNode({ name: 'managed-with-data', hasApiKey: true, peers: 12, latencyMs: 15 })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Managed');
    expect(html).toContain('>12<');
    expect(html).toContain('15ms');
  });

  it('renders a Source column header', () => {
    const nodes = [makeNode({ name: 'n' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('>Source<');
  });
});

// #869: the network-self-report-vs-chainId pure classifier — unchanged by
// the #913 de-duplication (only where the resulting glyph renders changed;
// see the 'exceptions-only' describe block below for that).
describe('networkConsistency', () => {
  it('is "consistent" when the reported network agrees with the registered chain id', () => {
    expect(networkConsistency(makeNode({ chainId: 50, network: 'mainnet' }))).toBe('consistent');
    expect(networkConsistency(makeNode({ chainId: 51, network: 'apothem' }))).toBe('consistent');
    expect(networkConsistency(makeNode({ chainId: 34093, network: 'chain-34093' }))).toBe('consistent');
  });

  it('is "mismatched" when a registered chain id disagrees with the reported network', () => {
    expect(networkConsistency(makeNode({ chainId: 5151, network: 'mainnet' }))).toBe('mismatched');
    expect(networkConsistency(makeNode({ chainId: 50, network: 'apothem' }))).toBe('mismatched');
  });

  it('is "unknown" — not "mismatched" — for a chain id with no registry entry', () => {
    expect(networkConsistency(makeNode({ chainId: 999999, network: 'chain-999999' }))).toBe('unknown');
    expect(networkConsistency(makeNode({ chainId: 999999, network: 'anything-else' }))).toBe('unknown');
  });

  it('is "unknown" when chainId is null', () => {
    expect(networkConsistency(makeNode({ chainId: null, network: null }))).toBe('unknown');
  });
});

// #913 phase 1: "exceptions-only badges" — the network-consistency glyph
// (#869) now renders ONLY for the two non-default outcomes.
describe('Flags column — network-consistency shown only when it fires (#913)', () => {
  it('renders no network-mismatch/unknown label for a consistent row', () => {
    const nodes = [makeNode({ name: 'good', chainId: 50, network: 'mainnet' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('Network mismatch');
    expect(html).not.toContain('not in the registry');
  });

  it('renders a mismatch label when the self-reported network disagrees with the chain id', () => {
    const nodes = [makeNode({ name: 'bad', chainId: 5151, network: 'mainnet' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Network mismatch: node reports &quot;mainnet&quot; but chain id 5151 expects &quot;devnet&quot;');
  });

  it('renders an unknown-chain label (never "mismatch") for an unregistered chain id', () => {
    const nodes = [makeNode({ name: 'novel-chain', chainId: 999999, network: 'chain-999999' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('not in the registry');
    const idx = html.indexOf('not in the registry');
    expect(html.slice(Math.max(0, idx - 200), idx)).not.toContain('mismatch');
  });
});

// =============================================================================
// #912 — the actual bug fix. NULL mining must never render as "Follower".
// =============================================================================
describe('#912 sealing tri-state (replaces the Miner/Follower ternary)', () => {
  it('renders NULL mining as "Unknown" — NEVER as "Follower"', () => {
    const nodes = [makeNode({ name: 'null-mining-node', mining: null })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('Follower');
    expect(html).toContain('Unknown');
  });

  it('renders mining: true as a self-reported "Sealing" badge', () => {
    const nodes = [makeNode({ name: 'sealing-node', mining: true })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Sealing (self-reported)');
    expect(html).not.toContain('Follower');
  });

  it('renders mining: false silently — no badge, and never "Follower"', () => {
    const nodes = [makeNode({ name: 'not-sealing-node', mining: false })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('Follower');
    expect(html).not.toContain('Sealing');
    expect(html).not.toContain('Unknown');
  });

  it('the string "Follower" never appears anywhere in the table, regardless of mining value', () => {
    const nodes = [
      makeNode({ name: 'a', mining: true }),
      makeNode({ name: 'b', mining: false }),
      makeNode({ name: 'c', mining: null }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('Follower');
  });
});

// =============================================================================
// #942 part 1, revised #946 — per-node role classification rendered in the
// table itself. The non-negotiable regression case: chain 747 has 11 live
// nodes sharing ONE producer coinbase — this must never render as 11
// "Validator (sealing)" badges. #946 replaced the underlying basis
// (self-reported `mining`) with OBSERVED recency + live-node share count, so
// the fixture now needs `sealingWindowsByChain` alongside
// `observedProducersByChain`, and a `nowMs` to resolve recency against.
// =============================================================================
describe('#942 part 1 — validator role classification (revised #946)', () => {
  const PRODUCER = '0x951312719a8a501336ddd0fd2fdf4cd199733157';
  const NOW_MS = 1_700_000_000_000;
  const RECENT_TS = new Date(NOW_MS - 5_000).toISOString(); // 5s ago
  const STALE_TS = new Date(NOW_MS - 10_000_000).toISOString(); // ~2.8h ago — well beyond the window below

  function producerSetWith(lastBlockTs: string) {
    return {
      50: measuredValue({
        chainId: 50,
        producers: [{ miner: PRODUCER, blocks: 100, lastBlockNumber: 100, lastBlockTs }],
        quorum: 1,
        windowStartBlock: 1,
        windowEndBlock: 100,
      }),
    };
  }
  const measuredWindow = {
    50: measuredValue({
      chainId: 50,
      periodSeconds: 2,
      periodSource: 'stats_blocks_measured' as const,
      validatorSetSize: 1,
      toleranceTurns: 4,
      windowSeconds: 8,
    }),
  };
  const unmeasuredWindow = {
    50: unmeasured('no measured block period for chain 50'),
  };

  it('CRITICAL: 11 nodes sharing one currently-producing coinbase render ZERO "Validator (sealing)" badges — all 11 render the ambiguous state instead', () => {
    const nodes = Array.from({ length: 11 }, (_, i) => makeNode({ name: `shared-${i}`, chainId: 50, coinbase: PRODUCER, mining: false }));
    const html = renderToString(
      <StatsNodeTable
        nodes={nodes}
        bestBlocks={{}}
        pageSize={25}
        observedProducersByChain={producerSetWith(RECENT_TS) as any}
        sealingWindowsByChain={measuredWindow as any}
        nowMs={NOW_MS}
      />
    );
    expect((html.match(/Validator \(sealing\)/g) ?? []).length).toBe(0); // NOT 1, NOT 11.
    expect((html.match(/Validator \(sealing — 11 nodes carry this address\)/g) ?? []).length).toBe(11);
  });

  it('exactly one live node carrying a currently-producing coinbase renders "Validator (sealing)"', () => {
    const nodes = [makeNode({ name: 'n', chainId: 50, coinbase: PRODUCER, mining: false })];
    const html = renderToString(
      <StatsNodeTable
        nodes={nodes}
        bestBlocks={{}}
        pageSize={25}
        observedProducersByChain={producerSetWith(RECENT_TS) as any}
        sealingWindowsByChain={measuredWindow as any}
        nowMs={NOW_MS}
      />
    );
    expect(html).toContain('Validator (sealing)');
  });

  it('renders "Validator address (not sealing)" for a producer coinbase that has not produced within the expected window', () => {
    const nodes = [makeNode({ name: 'n', chainId: 50, coinbase: PRODUCER, mining: false })];
    const html = renderToString(
      <StatsNodeTable
        nodes={nodes}
        bestBlocks={{}}
        pageSize={25}
        observedProducersByChain={producerSetWith(STALE_TS) as any}
        sealingWindowsByChain={measuredWindow as any}
        nowMs={NOW_MS}
      />
    );
    expect(html).toContain('Validator address (not sealing)');
  });

  it('renders "sealing unmeasured", never "not sealing", when the chain has no measured sealing-window basis', () => {
    const nodes = [makeNode({ name: 'n', chainId: 50, coinbase: PRODUCER, mining: false, clientType: 'besu' })];
    const html = renderToString(
      <StatsNodeTable
        nodes={nodes}
        bestBlocks={{}}
        pageSize={25}
        observedProducersByChain={producerSetWith(RECENT_TS) as any}
        sealingWindowsByChain={unmeasuredWindow as any}
        nowMs={NOW_MS}
      />
    );
    expect(html).toContain('sealing unmeasured');
    expect(html).not.toContain('not sealing)');
  });

  it('renders neither the new badge nor "Follower" for a non-producer coinbase (an ordinary follower stays silent)', () => {
    const nodes = [makeNode({ name: 'n', chainId: 50, coinbase: '0xnotaproducer00000000000000000000000000', mining: false })];
    const html = renderToString(
      <StatsNodeTable
        nodes={nodes}
        bestBlocks={{}}
        pageSize={25}
        observedProducersByChain={producerSetWith(RECENT_TS) as any}
        sealingWindowsByChain={measuredWindow as any}
        nowMs={NOW_MS}
      />
    );
    expect(html).not.toContain('Validator address');
    expect(html).not.toContain('Follower');
  });

  it('without observedProducersByChain at all (dormant, same convention as latestProducers), no new badge renders', () => {
    const nodes = [makeNode({ name: 'n', chainId: 50, coinbase: PRODUCER, mining: false })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('Validator address');
  });
});

// =============================================================================
// #913 phase 1 deliverable 2 — de-duplication: dropped/moved fields.
// =============================================================================
describe('de-duplication: dropped columns never render (#913)', () => {
  it('drops ip as a visible column (masked, no signal) — no bare IP as visible cell text', () => {
    // The ip may still appear inside a non-visible DOM plumbing attribute
    // (e.g. the row's aria-controls id, derived from the same stable
    // nodeRowKey #879 already uses) — that is not a rendered data column.
    // What must be gone is the IP shown as actual cell text, i.e. `>ip<`.
    const nodes = [makeNode({ name: 'n', ip: '203.0.113.9' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('>203.0.113.9<');
  });

  it('drops pending entirely — no "Pending" column header', () => {
    const nodes = [makeNode({ name: 'n', pending: 4 })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('>Pending<');
  });

  it('#1213 reinstates Uptime as a measured-or-dash column (owner request; was dropped by #913)', () => {
    const nodes = [makeNode({ name: 'n', uptimePercent: 99.9 })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('>Uptime<');
    expect(html).toContain('99.9');
  });

  it('drops the always-true "Active" dot — no "Active" text for a nominal row', () => {
    const nodes = [makeNode({ name: 'n', active: true, syncing: false })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('Active');
  });

  it('still surfaces Offline as an exception when a node is not active', () => {
    const nodes = [makeNode({ name: 'n', active: false })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Offline');
  });

  it('still surfaces Syncing as an exception when an active node is syncing', () => {
    const nodes = [makeNode({ name: 'n', active: true, syncing: true })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Syncing');
  });

  it('renders the merged column set (#913 kept columns + #1213 Role/Txpool/Uptime/Last sealed)', () => {
    const nodes = [makeNode({ name: 'n' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    for (const label of ['Node', 'Role', 'Source', 'Coinbase', 'Client', 'Block', 'Committed', 'Peers', 'Txpool', 'Propagation', 'Uptime', 'Last sealed', 'Flags']) {
      expect(html).toContain(`>${label}<`);
    }
  });
});

// =============================================================================
// #913 phase 1 deliverable 2/3 — chain header band + coinbase presentation.
// =============================================================================
describe('chain header band (#913 de-duplication)', () => {
  it('states the chain label and id once for a single-chain view', () => {
    const nodes = Array.from({ length: 11 }, (_, i) =>
      makeNode({ name: `n${i}`, chainId: 20931, network: 'chain-20931', country: 'FI', gasPrice: 1000 })
    );
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    // Registry has no entry for 20931, so the fallback label is used.
    expect(html).toContain('Network 20931');
    expect((html.match(/chain 20931/g) ?? []).length).toBe(1);
  });

  it('shows the uniform country once when every reporting node agrees', () => {
    const nodes = Array.from({ length: 3 }, (_, i) => makeNode({ name: `n${i}`, chainId: 20931, country: 'FI' }));
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('FI');
  });

  it('omits country entirely (never "mixed") when nodes on the chain disagree', () => {
    const nodes = [
      makeNode({ name: 'a', chainId: 5151, country: 'DE' }),
      makeNode({ name: 'b', chainId: 5151, country: 'FI' }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('mixed');
    expect(html).not.toContain('DE');
    expect(html).not.toContain('FI');
  });

  it('states the median gas price once when at least one node reports it', () => {
    const nodes = [
      makeNode({ name: 'a', chainId: 20931, gasPrice: 0 }),
      makeNode({ name: 'b', chainId: 20931, gasPrice: 1000 }),
      makeNode({ name: 'c', chainId: 20931, gasPrice: 1000000 }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    // #925 step 6: gas price moved to expansion-only (a <details>, always
    // present in the rendered HTML regardless of open/closed state).
    expect(html).toContain('gas price');
    expect(html).toContain('median 1,000 — reported units, not converted');
  });

  it('states "not reported" once (never fabricates 0) when no node on the chain reports gas price', () => {
    const nodes = [makeNode({ name: 'a', chainId: 20931, gasPrice: null })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('not reported — no node on this chain reported a gas price');
  });

  it('renders one header band per chain, even when rows interleave by block height ("all" mode)', () => {
    const nodes = [
      makeNode({ name: 'a50', chainId: 50, network: 'mainnet', blockNumber: 300 }),
      makeNode({ name: 'a51', chainId: 51, network: 'apothem', blockNumber: 299 }),
      makeNode({ name: 'b50', chainId: 50, network: 'mainnet', blockNumber: 298 }),
      makeNode({ name: 'b51', chainId: 51, network: 'apothem', blockNumber: 297 }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} listId="all" />);
    expect((html.match(/chain 50/g) ?? []).length).toBe(1);
    expect((html.match(/chain 51/g) ?? []).length).toBe(1);
  });
});

describe('coinbase presentation (#913 deliverables 2 + 3)', () => {
  it('renders "—" for a node with no configured coinbase', () => {
    const nodes = [makeNode({ name: 'n', coinbase: null })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('>—<');
  });

  it('renders a truncated address for a configured coinbase', () => {
    const nodes = [makeNode({ name: 'n', coinbase: '0x3fba8fca9e6c1f9597f146f80cc8aa6f2a079447' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('0x3fba');
    // Full value must still be present somewhere (title attr / expansion row), just not as the visible truncated text.
    expect(html).not.toContain('>0x3fba8fca9e6c1f9597f146f80cc8aa6f2a079447<');
  });

  it('shows a shared-by-N badge when several nodes on the same chain share a coinbase (measured: 8/11 on chain 20931)', () => {
    const shared = '0x3fba8fca9e6c1f9597f146f80cc8aa6f2a079447';
    const nodes = [
      ...Array.from({ length: 8 }, (_, i) => makeNode({ name: `s${i}`, chainId: 20931, coinbase: shared })),
      makeNode({ name: 'solo', chainId: 20931, coinbase: '0xsolo000000000000000000000000000000000' }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('×8');
  });

  it('never shows a shared-by-N badge for a coinbase used by only one node', () => {
    const nodes = [makeNode({ name: 'solo', chainId: 20931, coinbase: '0xsolo000000000000000000000000000000000' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('×1');
  });

  it('does not scope coinbase sharing across different chains', () => {
    const addr = '0xshared0000000000000000000000000000000';
    const nodes = [
      makeNode({ name: 'a', chainId: 50, network: 'mainnet', coinbase: addr }),
      makeNode({ name: 'b', chainId: 51, network: 'apothem', coinbase: addr }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    // Each appears alone on its own chain — never "shared by 2".
    expect(html).not.toContain('×2');
  });

  // #935: 0x0000…0000 means "no etherbase set", not a configured address —
  // it must never render as an address and never as a bare blank cell (which
  // would be indistinguishable from the null-coinbase "—" case above).
  it('renders an explicit "No coinbase configured" state for the zero address, never the raw address', () => {
    const nodes = [makeNode({ name: 'n', coinbase: '0x0000000000000000000000000000000000000000' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('No coinbase configured');
    // truncateAddress's own separator ("...") — the truncated zero address
    // must never appear as visible text, in either the cell or the
    // expansion row's "full value" line.
    expect(html).not.toContain('0x0000...0000');
    expect(html).not.toContain('>0x0000000000000000000000000000000000000000<');
  });

  it('renders "No coinbase configured" case-insensitively for an upper-case zero address', () => {
    const nodes = [makeNode({ name: 'n', coinbase: '0x0000000000000000000000000000000000000000'.toUpperCase() })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('No coinbase configured');
  });

  it('never counts the zero address toward the shared-by-N badge — "7 nodes share the absence of a coinbase" is not a group', () => {
    const zero = '0x0000000000000000000000000000000000000000';
    const nodes = Array.from({ length: 7 }, (_, i) => makeNode({ name: `z${i}`, chainId: 747, coinbase: zero }));
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('×7');
    expect(html).not.toContain('×6');
  });

  it('links to the explorer only when the chain registry has one (mainnet does, an unregistered chain does not)', () => {
    const withExplorer = [makeNode({ name: 'a', chainId: 50, network: 'mainnet', coinbase: '0xabc' })];
    const withoutExplorer = [makeNode({ name: 'b', chainId: 999999, network: 'chain-999999', coinbase: '0xabc' })];
    const htmlWith = renderToString(<StatsNodeTable nodes={withExplorer} bestBlocks={{}} pageSize={25} />);
    const htmlWithout = renderToString(<StatsNodeTable nodes={withoutExplorer} bestBlocks={{}} pageSize={25} />);
    expect(htmlWith).toContain('https://xdcscan.com/address/0xabc');
    expect(htmlWithout).not.toContain('/address/0xabc');
  });
});

describe('block + behind merged column (#913)', () => {
  it('shows the block number alone (no "behind" sub-line) when fully caught up', () => {
    const nodes = [makeNode({ name: 'n', chainId: 50, blockNumber: 100 })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{ 50: 100 }} pageSize={25} />);
    expect(html).toContain('100');
    expect(html).not.toContain('behind');
  });

  it('shows a "N behind" sub-line when the node lags the chain best block', () => {
    const nodes = [makeNode({ name: 'n', chainId: 50, blockNumber: 90 })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{ 50: 100 }} pageSize={25} />);
    expect(html).toContain('10<!-- --> behind');
  });

  it('keeps the Block cell at a fixed line count across pushes: lag within the at-tip band is not shown', () => {
    const lines = (blockNumber: number) => {
      const html = renderToString(
        <StatsNodeTable nodes={[makeNode({ name: 'n', chainId: 50, blockNumber })]} bestBlocks={{ 50: 100 }} pageSize={25} />
      );
      const cell = html.slice(html.indexOf('data-label="Block"'));
      return { behind: html.includes('behind'), spans: (cell.slice(0, cell.indexOf('</td>')).match(/class="block/g) ?? []).length };
    };
    expect(lines(98).behind).toBe(false); // 2 behind = at tip
    expect(lines(98).spans).toBe(lines(100).spans);
    expect(lines(90).spans).toBe(lines(100).spans); // a real lag shares the age line
  });
});

// ===========================================================================
// #933: the node table's red "N behind" text must never contradict the
// underperformance verdict badge rendered next to it — a live capture showed
// a mainnet node simultaneously reading "32,038,894 behind" in red AND
// "Unmeasured" in the attention list, sourced from two independently-
// computed lag figures (the legacy `bestBlocks` seed vs. `evaluateNode`'s own
// `chain.tip`-derived lag). `resolveDisplayBehind` makes that impossible by
// construction: once a verdict exists, it is the verdict's own figure (or
// nothing) that renders, never a second number.
// ===========================================================================
describe('resolveDisplayBehind (#933 — reconciling the two "behind" code paths)', () => {
  it('keeps the legacy bestBlocks-derived figure when the chain has no verdict wired at all (unchanged behaviour)', () => {
    expect(resolveDisplayBehind(42, null)).toBe(42);
    expect(resolveDisplayBehind(null, null)).toBeNull();
  });

  it('shows nothing when the verdict is unmeasured — never a number next to an "Unmeasured" badge', () => {
    // Chain reads live (Gate 0) but blocks.recent[chainId] is transiently
    // empty on this render — the exact #933 gap (see
    // lib/stats-underperformance.ts buildChainVerdictContext's own doc
    // comment on the nodes/blocks WS channel divergence).
    const chainWithNoTip: ChainVerdictContext = {
      liveness: 'live',
      tip: unmeasured('no stats_blocks rows for this chain to derive a tip from'),
      periodMs: 2000,
    };
    const verdict = resolveNodeVerdict(
      { chainId: 50, blockNumber: 73_383_236, active: true },
      'geth-mainnet-167.235.13.x@50',
      { 50: chainWithNoTip },
      {}
    );
    expect(verdict?.state).toBe('unmeasured');
    // The legacy bestBlocks path (seeded from another, healthier reporting
    // node) would still say "32,038,894 behind" here — exactly the reported
    // contradiction. resolveDisplayBehind suppresses it rather than showing
    // a number next to a badge that says "cannot grade this".
    expect(resolveDisplayBehind(32_038_894, verdict)).toBeNull();
  });

  it('keeps the legacy figure for an offline node — UnderperformanceFlag renders no badge for offline, so there is nothing to contradict', () => {
    const verdict: NodeVerdict = { state: 'offline', reason: 'node has not reported within the freshness window (is_active = false)' };
    expect(resolveDisplayBehind(500, verdict)).toBe(500);
  });

  it('uses the verdict\'s OWN lag figure for a failing node — the exact tip evaluateNode scored, never a second independently-computed number', () => {
    // Mainnet shape (#933): tip 105,570,561, node at 73,383,236 ->
    // 32,187,325 behind.
    const chain: ChainVerdictContext = { liveness: 'live', tip: measuredValue(105_570_561), periodMs: 2000 };
    const verdict = resolveNodeVerdict(
      { chainId: 50, blockNumber: 73_383_236, active: true },
      'geth-mainnet-167.235.13.x@50',
      { 50: chain },
      {}
    );
    expect(verdict?.state).toBe('failing');
    // Deliberately pass a DIFFERENT legacy number (999) to prove it is
    // discarded outright, not merely equal by coincidence.
    expect(resolveDisplayBehind(999, verdict)).toBe(32_187_325);
  });

  it('renders the verdict-sourced figure in the table markup, not the legacy one, once a verdict is wired', () => {
    const nodes = [makeNode({ name: 'geth-mainnet-167.235.13.x', chainId: 50, blockNumber: 73_383_236, active: true })];
    const chainVerdictContext = {
      50: { liveness: 'live' as const, tip: measuredValue(105_570_561), periodMs: 2000 },
    };
    const html = renderToString(
      <StatsNodeTable
        nodes={nodes}
        // Deliberately a wrong/disagreeing legacy bestBlock — must not win.
        bestBlocks={{ 50: 73_383_236 + 999 }}
        chainVerdictContext={chainVerdictContext}
        pageSize={25}
      />
    );
    expect(html).toContain('32,187,325<!-- --> behind');
    expect(html).not.toContain('999<!-- --> behind');
  });
});

describe('committed lag column (#913, from lastCommitted)', () => {
  it('renders the numeric lag when both blockNumber and lastCommitted are present', () => {
    const nodes = [
      makeNode({ name: 'n', blockNumber: 105, lastCommitted: { number: 100, round: 5, hash: null } }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('>5<');
  });

  it('renders "—" (never a fabricated 0) when lastCommitted is not reported', () => {
    const nodes = [makeNode({ name: 'n', blockNumber: 105, lastCommitted: null })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('lastCommitted not reported by this node');
  });
});

describe('latest block producer highlight (#913 deliverable 4)', () => {
  it('highlights the row whose configured coinbase matches the chain\'s latest observed producer', () => {
    const nodes = [makeNode({ name: 'producer-node', chainId: 20931, coinbase: '0xabc' })];
    const html = renderToString(
      <StatsNodeTable nodes={nodes} bestBlocks={{}} latestProducers={{ 20931: '0xabc' }} pageSize={25} />
    );
    expect(html).toContain('latest producer');
  });

  it('does not highlight when the coinbase does not match the observed producer', () => {
    const nodes = [makeNode({ name: 'other-node', chainId: 20931, coinbase: '0xdef' })];
    const html = renderToString(
      <StatsNodeTable nodes={nodes} bestBlocks={{}} latestProducers={{ 20931: '0xabc' }} pageSize={25} />
    );
    expect(html).not.toContain('latest producer');
  });

  it('never highlights anything when latestProducers is omitted (e.g. the static /share page)', () => {
    const nodes = [makeNode({ name: 'n', chainId: 20931, coinbase: '0xabc' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('latest producer');
  });

  // #935 defence-in-depth: a zero-address coinbase must never read as
  // "matches the latest producer", even in the unobserved case where the
  // reported latest producer were itself the zero address.
  it('never highlights a node whose coinbase is the zero address, even if the reported producer is also 0x0', () => {
    const zero = '0x0000000000000000000000000000000000000000';
    const nodes = [makeNode({ name: 'n', chainId: 20931, coinbase: zero })];
    const html = renderToString(
      <StatsNodeTable nodes={nodes} bestBlocks={{}} latestProducers={{ 20931: zero }} pageSize={25} />
    );
    expect(html).not.toContain('latest producer');
  });
});

describe('expansion row (#913 deliverable 2)', () => {
  it('is collapsed by default — expansion-only detail is not present in the initial render', () => {
    const nodes = [
      makeNode({
        name: 'n',
        blockHash: '0xexpandedhash',
        clientVersion: 'XDC/raw-string/v1.0.0',
        gasPrice: 12345,
        ip: '203.0.113.5',
      }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('0xexpandedhash');
    expect(html).not.toContain('12345');
  });

  it('renders an accessible expand toggle button per row', () => {
    const nodes = [makeNode({ name: 'n' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Expand details for n');
  });
});

// =============================================================================
// #925 step 4 — 'all' mode exceptions-first filter.
// =============================================================================

/** A live, non-stalled chain with a real tip — feeds resolveNodeVerdict via
 *  chainVerdictContext so blockNumber alone decides at-head/degraded/failing. */
function liveChainCtx(tip: number, periodMs = 2000): ChainVerdictContext {
  return { liveness: 'live', tip: measuredValue(tip), periodMs };
}

/** React's SSR output interleaves `<!-- -->` comment markers between
 *  interpolated JSX expressions (e.g. `1<!-- --> at head`) — strip them so
 *  assertions can match the rendered text as a human reads it, same as
 *  every other test in this file already tolerates via inline `<!-- -->`
 *  literals in its expected strings; this just does it in bulk for the
 *  longer sentences the exceptions-first bar renders. */
function stripReactComments(html: string): string {
  return html.replace(/<!--\s*-->/g, '');
}

describe('effectiveListIdentity (#925 step 4 — the pagination/filter sharp edge)', () => {
  it('is the raw listId, unchanged, when exceptionsFirst is off (every other caller)', () => {
    expect(effectiveListIdentity('all', false, false)).toBe('all');
    expect(effectiveListIdentity(51, false, true)).toBe(51);
  });

  it('differs between the filtered view and "show all nodes" for the SAME listId', () => {
    const filtered = effectiveListIdentity('all', true, false);
    const showingAll = effectiveListIdentity('all', true, true);
    expect(filtered).not.toBe(showingAll);
  });

  it('composing with listIdentityChanged: toggling "show all nodes" IS a list-identity change (resets to page 1)', () => {
    const before = { listId: effectiveListIdentity('all', true, false), pageSize: 25 };
    const after = { listId: effectiveListIdentity('all', true, true), pageSize: 25 };
    expect(listIdentityChanged(before, after)).toBe(true);
  });

  it('composing with listIdentityChanged: a routine WS refresh of the SAME toggle state is NOT a list-identity change', () => {
    const before = { listId: effectiveListIdentity('all', true, false), pageSize: 25 };
    const after = { listId: effectiveListIdentity('all', true, false), pageSize: 25 };
    expect(listIdentityChanged(before, after)).toBe(false);
    // This is exactly the case where a node entering/leaving the attention
    // set must NOT reset to page 1 — that shrink/growth is handled by the
    // separate, untouched clampPage effect (see clampPage's own tests above)
    // reacting to totalPages, never by this identity check.
  });

  it('switching chains while exceptionsFirst is active is still a list-identity change', () => {
    const before = { listId: effectiveListIdentity('all', true, false), pageSize: 25 };
    const after = { listId: effectiveListIdentity(51, true, false), pageSize: 25 };
    expect(listIdentityChanged(before, after)).toBe(true);
  });
});

describe('StatsNodeTable exceptionsFirst — filters to attention rows, counts healthy (#925 step 4)', () => {
  it('hides an at-head (healthy) node and shows a failing one', () => {
    const chainVerdictContext = { 50: liveChainCtx(1_000_000) };
    const nodes = [
      makeNode({ name: 'healthy-node', chainId: 50, blockNumber: 1_000_000, active: true }),
      makeNode({ name: 'frozen-validator-0xcd0775', chainId: 50, blockNumber: 10, active: true }),
    ];
    const html = renderToString(
      <StatsNodeTable nodes={nodes} bestBlocks={{}} chainVerdictContext={chainVerdictContext} exceptionsFirst pageSize={25} />
    );
    expect(html).not.toContain('healthy-node');
    expect(html).toContain('frozen-validator-0xcd0775');
    // Counted, not listed.
    expect(stripReactComments(html)).toContain('1 at head');
  });

  // ── The converse the epic explicitly calls out: the alarm must stay
  // reachable — twice this month a false-alarm fix made it unreachable.
  it('converse stays reachable: a failing node appears in the filtered view alongside healthy nodes that are hidden', () => {
    const chainVerdictContext = { 34093: liveChainCtx(205_469) };
    const nodes = [
      ...Array.from({ length: 13 }, (_, i) => makeNode({ name: `ok-${i}`, chainId: 34093, blockNumber: 205_469 })),
      makeNode({ name: 'xdclabs-v12-xone-prod-validator-0xcd0775', chainId: 34093, blockNumber: 41_671 }),
    ];
    const html = renderToString(
      <StatsNodeTable nodes={nodes} bestBlocks={{}} chainVerdictContext={chainVerdictContext} exceptionsFirst pageSize={25} />
    );
    expect(html).toContain('xdclabs-v12-xone-prod-validator-0xcd0775');
    for (let i = 0; i < 13; i++) expect(html).not.toContain(`ok-${i}`);
    expect(stripReactComments(html)).toContain('13 at head');
  });

  it('shows an offline node in the filtered view', () => {
    const chainVerdictContext = { 50: liveChainCtx(100) };
    const nodes = [
      makeNode({ name: 'gone-dark', chainId: 50, blockNumber: 100, active: false }),
      makeNode({ name: 'fine', chainId: 50, blockNumber: 100, active: true }),
    ];
    const html = renderToString(
      <StatsNodeTable nodes={nodes} bestBlocks={{}} chainVerdictContext={chainVerdictContext} exceptionsFirst pageSize={25} />
    );
    expect(html).toContain('gone-dark');
    expect(html).not.toContain('>fine<');
  });

  it('shows an unmeasured node (chain stalled — Gate 0) in the filtered view, with its reason still reachable', () => {
    const stalledCtx: ChainVerdictContext = {
      liveness: 'stalled',
      livenessReason: 'chain tip has not advanced in over an hour (last block 53h ago)',
      tip: unmeasured('chain stalled'),
      periodMs: null,
    };
    const nodes = [makeNode({ name: 'stuck-on-5151', chainId: 5151, blockNumber: 329_306, active: true })];
    const html = renderToString(
      <StatsNodeTable nodes={nodes} bestBlocks={{}} chainVerdictContext={{ 5151: stalledCtx }} exceptionsFirst pageSize={25} />
    );
    expect(html).toContain('stuck-on-5151');
    expect(html).toContain('Unmeasured');
  });

  it('renders a "show all N nodes" control with a real accessible name', () => {
    const chainVerdictContext = { 50: liveChainCtx(100) };
    const nodes = [makeNode({ name: 'frozen', chainId: 50, blockNumber: 10, active: true })];
    const html = renderToString(
      <StatsNodeTable nodes={nodes} bestBlocks={{}} chainVerdictContext={chainVerdictContext} exceptionsFirst pageSize={25} />
    );
    expect(html).toMatch(/Show all \d+ nodes?/);
  });

  // ===========================================================================
  // #955 R6 — the exceptions-only view never paginates: every exception is
  // reachable on one render, even when it exceeds the (25-row) page size
  // that still governs the "show all nodes" census path.
  // ===========================================================================
  describe('#955 R6 — unpaginated exceptions view', () => {
    it('renders every failing node with no pagination controls, even past the page size', () => {
      const chainVerdictContext = { 51: liveChainCtx(100) };
      const nodes = Array.from({ length: 40 }, (_, i) =>
        makeNode({ name: `failing-${i}`, chainId: 51, blockNumber: 10, active: true })
      );
      const html = renderToString(
        <StatsNodeTable nodes={nodes} bestBlocks={{}} chainVerdictContext={chainVerdictContext} exceptionsFirst pageSize={25} />
      );
      for (let i = 0; i < 40; i++) expect(html).toContain(`failing-${i}`);
      expect(html).not.toMatch(/Page \d+ \/ \d+/);
      expect(html).not.toContain('Previous page');
      expect(html).not.toContain('Next page');
    });

    it('keeps pagination for the census path — a single-chain drill-in (exceptionsFirst false) still paginates past the page size (#872 untouched)', () => {
      const chainVerdictContext = { 51: liveChainCtx(1_000_000) };
      const nodes = Array.from({ length: 40 }, (_, i) =>
        makeNode({ name: `node-${i}`, chainId: 51, blockNumber: 1_000_000, active: true })
      );
      // No `exceptionsFirst` — the shape every single-chain drill-in and the
      // static /share/[token] snapshot already use, unaffected by R6.
      const html = renderToString(
        <StatsNodeTable nodes={nodes} bestBlocks={{}} chainVerdictContext={chainVerdictContext} pageSize={25} />
      );
      expect(stripReactComments(html)).toMatch(/Page \d+ \/ \d+/);
    });
  });

  it('never renders the exceptions-first bar or toggle when exceptionsFirst is not passed (every existing caller)', () => {
    const nodes = [makeNode({ name: 'n' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toMatch(/Show all \d+ nodes?/);
    expect(html).not.toContain('need attention');
  });

  // ===========================================================================
  // The non-negotiable: an empty attention list must be trustworthy — three
  // states, never conflated (lib/stats-attention-filter.ts).
  // ===========================================================================
  describe('empty attention list — three honest states, never conflated', () => {
    it('STATE 1 — a positively-earned all-clear when every node resolves at-head', () => {
      const chainVerdictContext = { 50: liveChainCtx(100) };
      const nodes = [
        makeNode({ name: 'a', chainId: 50, blockNumber: 100 }),
        makeNode({ name: 'b', chainId: 50, blockNumber: 100 }),
      ];
      const html = renderToString(
        <StatsNodeTable nodes={nodes} bestBlocks={{}} chainVerdictContext={chainVerdictContext} exceptionsFirst pageSize={25} />
      );
      expect(html).toContain('No nodes need attention');
      // #954 R1: the bar now states the actual healthy count rather than
      // asserting "all N measured" — honest even once syncing nodes (which
      // are neither an exception nor confirmed at-head) exist.
      expect(stripReactComments(html)).toContain('2 of 2 measured nodes at head');
    });

    // ── THE dangerous case this whole feature exists to prevent ──────────
    it('STATE 2 — an all-unmeasured (dormant) fleet is NEVER rendered as all-clear', () => {
      // No chainVerdictContext entry at all for chain 999999 -> every node's
      // verdict resolves null (resolveNodeVerdict's own "nothing was asked
      // to be measured" contract) -> dormant, not healthy, not an exception.
      const nodes = [
        makeNode({ name: 'a', chainId: 999999, blockNumber: 100 }),
        makeNode({ name: 'b', chainId: 999999, blockNumber: 200 }),
      ];
      const html = renderToString(
        <StatsNodeTable nodes={nodes} bestBlocks={{}} chainVerdictContext={{}} exceptionsFirst pageSize={25} />
      );
      expect(html).not.toContain('No nodes need attention');
      expect(html).not.toContain('2 of 2 measured nodes at head');
      expect(html).toContain('not the same as all clear');
      expect(html).toContain('2 of 2');
    });

    it('STATE 3 — loading (no nodes at all) still reads as "no nodes", not a false all-clear or a false alarm', () => {
      const html = renderToString(
        <StatsNodeTable nodes={[]} bestBlocks={{}} chainVerdictContext={{}} exceptionsFirst pageSize={25} />
      );
      expect(html).not.toContain('No nodes need attention');
      expect(html).not.toContain('not the same as all clear');
      expect(html).toContain('No nodes reporting');
    });
  });
});

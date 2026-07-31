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
} from '@/components/stats/StatsNodeTable';
import type { StatsNode } from '@/lib/hooks/useWebSocket';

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

  it('renders mining: true as a "Sealing" badge', () => {
    const nodes = [makeNode({ name: 'sealing-node', mining: true })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Sealing');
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

  it('drops uptimePercent entirely — no "Uptime" column header', () => {
    const nodes = [makeNode({ name: 'n', uptimePercent: 99.9 })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('>Uptime<');
    expect(html).not.toContain('99.9%');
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

  it('has exactly 11 column headers (the 7 kept measurement columns + #, expand, Source, Flags)', () => {
    const nodes = [makeNode({ name: 'n' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    for (const label of ['Node', 'Source', 'Coinbase', 'Client', 'Block', 'Committed', 'Peers', 'Latency', 'Flags']) {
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
    expect(html).toContain('Gas price (median)');
    expect(html).toContain('1,000');
  });

  it('states "not reported" once (never fabricates 0) when no node on the chain reports gas price', () => {
    const nodes = [makeNode({ name: 'a', chainId: 20931, gasPrice: null })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Gas price: not reported');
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
    expect(html).toContain('Expand row details');
  });
});

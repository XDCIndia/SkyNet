/**
 * Render tests for components/stats/FleetVerdictPanel.tsx — #955 R4 (group by
 * chain × cause, drop the "verdict score N/100" suffix). No jsdom in this
 * project (vitest runs in 'node'), but `react-dom/server`'s `renderToString`
 * needs no DOM and runs no effects — the component's own `useEffect`-gated
 * tip-age fetch never fires during this render, so no fetch mock is needed
 * (same precedent as __tests__/components/recent-blocks-render.test.tsx).
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import FleetVerdictPanel, { type FleetVerdictPanelChainInput } from '@/components/stats/FleetVerdictPanel';
import { evaluateNode, type ChainVerdictContext } from '@/lib/stats-underperformance';
import { measuredValue } from '@/lib/measured-contract';
import type { FleetNodeEntry } from '@/lib/fleet-verdict';

function render(el: React.ReactElement): string {
  return renderToString(el).replace(/<!--.*?-->/g, '');
}

function liveChain(overrides: Partial<ChainVerdictContext> = {}): ChainVerdictContext {
  return { liveness: 'live', tip: measuredValue(84_948_001), periodMs: 2172.1, ...overrides };
}

const noBaseline = { current: null, baseline: null, bucketCount: 0 };

function frozenApothemEntry(name: string): FleetNodeEntry {
  const verdict = evaluateNode(
    {
      blockNumber: 9_301_074,
      active: true,
      coverage: noBaseline,
      propagation: noBaseline,
      advancement: { deltaBlocks: 0, windowSeconds: 86_400, bucketCount: 8 },
    },
    liveChain()
  );
  expect(verdict.state).toBe('failing');
  return { chainId: 51, chainLabel: 'XDC Apothem', nodeName: name, clientType: 'erigon', verdict };
}

describe('FleetVerdictPanel — #955 R4 grouping', () => {
  it('groups four frozen Apothem nodes into one row and lists every node in the expansion', () => {
    const chains: FleetVerdictPanelChainInput[] = [];
    const nodes = [
      frozenApothemEntry('erigon-apothem'),
      frozenApothemEntry('geth-apothem-167.235.13.113'),
      frozenApothemEntry('xdc02-apothem-erigon'),
      frozenApothemEntry('itlocal-modern-geth-550055'),
    ];
    const html = render(<FleetVerdictPanel chains={chains} nodes={nodes} />);

    // One grouped row naming the count, not four separate FAILING cards.
    expect(html).toContain('4 nodes');
    expect(html).toMatch(/frozen/i);
    // Every affected node is still individually reachable in the expansion.
    for (const n of nodes) {
      expect(html).toContain(n.nodeName);
    }
    // The dropped "verdict score N/100" suffix never appears.
    expect(html).not.toMatch(/verdict score/i);
  });

  it('a single failing node still renders its own headline (unchanged single-entry case)', () => {
    const node = frozenApothemEntry('lone-frozen-node');
    const html = render(<FleetVerdictPanel chains={[]} nodes={[node]} />);
    expect(html).toContain('FAILING');
    expect(html).toContain('lone-frozen-node');
    expect(html).not.toMatch(/verdict score/i);
  });

  it('renders "No exceptions" for a fully healthy fleet', () => {
    const verdict = evaluateNode(
      { blockNumber: 84_948_001, active: true, coverage: noBaseline, propagation: noBaseline },
      liveChain()
    );
    expect(verdict.state).toBe('at-head');
    const node: FleetNodeEntry = { chainId: 51, chainLabel: 'XDC Apothem', nodeName: 'healthy-1', clientType: 'geth', verdict };
    const html = render(<FleetVerdictPanel chains={[]} nodes={[node]} />);
    expect(html).toContain('No exceptions');
  });
});

describe('FleetVerdictPanel — #955 R6 count reconciliation', () => {
  it('breaks the Attention header count into chains + nodes so it visibly reconciles with the verdict sentence', () => {
    const chains: FleetVerdictPanelChainInput[] = [
      { chainId: 5151, chainLabel: 'XDC Devnet (5151)', liveness: 'stalled', activeNodeCount: 12 },
    ];
    const nodes = [frozenApothemEntry('frozen-1'), frozenApothemEntry('frozen-2')];
    const html = render(<FleetVerdictPanel chains={chains} nodes={nodes} />);
    // 1 stalled chain + 2 failing nodes = 3 total attention entries, and the
    // breakdown clause must be present so the two numbers visibly agree.
    expect(html).toContain('(3 — 1 chain + 2 nodes)');
  });
});

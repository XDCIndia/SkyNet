/**
 * Render tests for components/stats/XdposConsensusPanel.tsx — #955 R8
 * (retire the per-tile "Observed QC: unmeasured" chip; state the QC gap
 * once in the panel's method footer). No jsdom in this project (vitest
 * runs in 'node'), but `react-dom/server`'s `renderToString` needs no DOM
 * and runs no effects, so the component's own `useEffect`-gated fetch never
 * fires during this render (same precedent as
 * __tests__/components/fleet-verdict-panel-render.test.tsx) — every render
 * below exercises the initial (pre-fetch) render, which is enough to prove
 * the chip is gone and the footer note is always present.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import XdposConsensusPanel from '@/components/stats/XdposConsensusPanel';

function render(el: React.ReactElement): string {
  return renderToString(el).replace(/<!--.*?-->/g, '');
}

describe('XdposConsensusPanel — #955 R8', () => {
  it('never renders a per-tile "Observed QC: unmeasured" chip on an RPC chain (mainnet, 50)', () => {
    const html = render(
      <XdposConsensusPanel chainId={50} chainLabel="XDC Mainnet" blockNumber={1000} latestProducer={null} />
    );
    expect(html).not.toContain('Observed QC: unmeasured');
  });

  it('never renders a per-tile "Observed QC: unmeasured" chip on a non-RPC chain (34093)', () => {
    const html = render(
      <XdposConsensusPanel chainId={34093} chainLabel="Net 34093" blockNumber={1000} latestProducer={null} />
    );
    expect(html).not.toContain('Observed QC: unmeasured');
  });

  it('states the QC gap once, in the method footer, regardless of chain', () => {
    const mainnet = render(
      <XdposConsensusPanel chainId={50} chainLabel="XDC Mainnet" blockNumber={1000} latestProducer={null} />
    );
    const other = render(
      <XdposConsensusPanel chainId={34093} chainLabel="Net 34093" blockNumber={1000} latestProducer={null} />
    );
    expect(mainnet).toContain('Observed QC signatures: not recorded anywhere in this system');
    expect(other).toContain('Observed QC signatures: not recorded anywhere in this system');
    // Exactly once — not a chip per tile plus a footer restating it.
    expect((mainnet.match(/Observed QC/g) ?? []).length).toBe(1);
  });
});

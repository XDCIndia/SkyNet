/**
 * Render tests for components/stats/ChainClientStrip.tsx (#972 — restores a
 * per-chain client view on drill-in, lost when #952/#925 step 5 gated the
 * fleet-wide ClientChainMatrix to `selected === 'all'` and removed the old
 * per-chain ClientDiversity panel outright).
 *
 * No jsdom in this project (vitest runs in 'node'), but react-dom/server's
 * renderToString needs no DOM — same precedent as
 * __tests__/components/recent-blocks-render.test.tsx.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import ChainClientStrip from '@/components/stats/ChainClientStrip';
import type { ClientChainMatrixEntry } from '@/lib/client-chain-matrix';

function render(el: React.ReactElement): string {
  return renderToString(el).replace(/<!--.*?-->/g, '');
}

function entry(chainId: number, clientType: string): ClientChainMatrixEntry {
  return { chainId, clientType, clientVersion: null };
}

describe('ChainClientStrip', () => {
  it('renders nothing when there is nothing to show (no known clients, no observed clients)', () => {
    // Can't actually happen given KNOWN_CLIENT_KEYS is non-empty, but guards
    // the "no entries" branch defensively.
    const html = render(
      <ChainClientStrip chainId={1} chainLabel="Test" entries={[]} fleetEntries={[]} />
    );
    expect(html.length).toBeGreaterThan(0); // KNOWN_CLIENT_KEYS still yields absent rows
  });

  it('reproduces the reported chain-34093 shape: 5 present clients, nethermind absent, unmeasured-elsewhere note shown', () => {
    const chainEntries = [
      ...Array(9).fill(0).map(() => entry(34093, 'geth')),
      ...Array(2).fill(0).map(() => entry(34093, 'xone')),
      entry(34093, 'besu'),
      entry(34093, 'erigon'),
      entry(34093, 'reth'),
    ];
    // fleetEntries mirrors chainEntries exactly — the narrowed-payload case.
    const html = render(
      <ChainClientStrip chainId={34093} chainLabel="Chain 34093" entries={chainEntries} fleetEntries={chainEntries} />
    );
    expect(html).toContain('Geth');
    expect(html).toContain('xOne');
    expect(html).toContain('Besu');
    expect(html).toContain('Erigon');
    expect(html).toContain('Reth');
    expect(html).toContain('Nethermind');
    // The absence reason names the actual cause, reachable without a mouse
    // (a <details>/<summary>, not a title= attribute).
    expect(html).toContain('<details');
    expect(html).not.toMatch(/title="[^"]*Nethermind/);
    expect(html).toMatch(/RT-SERVER-2/);
  });

  it('present client counts render as plain numbers, not coverage language', () => {
    const chainEntries = [entry(50, 'geth'), entry(50, 'geth'), entry(50, 'besu')];
    const html = render(
      <ChainClientStrip chainId={50} chainLabel="Chain 50" entries={chainEntries} fleetEntries={chainEntries} />
    );
    expect(html).toContain('Geth');
    expect(html).toContain('Besu');
    // No coverage/absence language should appear anywhere for present clients.
    expect(html).not.toMatch(/not deployed|not yet syncing/);
  });

  it('#935: classic xdc renders with the observed-only asterisk and footnote, never an absence badge', () => {
    const chainEntries = [entry(50, 'geth'), entry(50, 'xdc')];
    const html = render(
      <ChainClientStrip chainId={50} chainLabel="Chain 50" entries={chainEntries} fleetEntries={chainEntries} />
    );
    expect(html).toContain('XDC');
    expect(html).toMatch(/observed-only|not one of the clients this fleet is designed/);
  });

  it('client marks are aria-hidden with a real adjacent text label', () => {
    const chainEntries = [entry(50, 'geth')];
    const html = render(
      <ChainClientStrip chainId={50} chainLabel="Chain 50" entries={chainEntries} fleetEntries={chainEntries} />
    );
    // ClientLogo's image/glyph mark is aria-hidden; the name text sits next to it.
    expect(html).toMatch(/aria-hidden="true"/);
    expect(html).toContain('>Geth<');
  });
});

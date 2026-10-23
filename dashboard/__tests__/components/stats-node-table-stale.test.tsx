/**
 * Node-table dedupe/stale UX: offline rows collapse into an "Offline / stale
 * (n)" section, folded names render as an alias badge, and the exceptions-
 * first view (where offline IS an exception) never hides them. Same
 * conventions as stats-node-table.test.tsx (renderToString, no jsdom).
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import StatsNodeTable from '@/components/stats/StatsNodeTable';
import type { StatsNode } from '@/lib/hooks/useWebSocket';

function makeNode(overrides: Partial<StatsNode> = {}): StatsNode {
  return {
    name: 'node-a',
    chainId: 2040,
    network: 'chain-2040',
    ip: null,
    coinbase: null,
    clientType: 'geth',
    clientVersion: 'XDC/x/v1.17.9-xdc.19/linux-amd64/go1.25.0',
    blockNumber: 100,
    blockHash: null,
    peers: 6,
    pending: 0,
    queued: null,
    lastSeen: '2026-10-23T19:06:32.000Z',
    gasPrice: null,
    latencyMs: 0,
    active: true,
    syncing: false,
    mining: null,
    uptimePercent: 100,
    propagationMs: 0,
    lastCommitted: null,
    lat: null,
    lng: null,
    country: null,
    ...overrides,
  };
}

const live = makeNode({ name: 'xdc02-net2040-modern-fe49', aliases: ['xdc01-net2040-modern-929a783b-M6'] });
const stale = makeNode({ name: 'xdc01-net2040-legacy-v3.0.0-L3', active: false, blockNumber: 19754, lastSeen: '2026-10-21T12:13:42.000Z' });

describe('StatsNodeTable stale section + aliases', () => {
  it('hides offline rows by default behind an "Offline / stale (n)" toggle and counts them', () => {
    const html = renderToString(<StatsNodeTable nodes={[live, stale]} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Offline / stale (1)');
    expect(html).toContain('xdc02-net2040-modern-fe49');
    expect(html).not.toContain('legacy-L3');
    expect(html).toContain('1 of 2 nodes');
  });

  it('renders folded names as an alias badge with the full list in the tooltip', () => {
    const html = renderToString(<StatsNodeTable nodes={[live]} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('+1 alias');
    expect(html).toContain('Also seen as: xdc01-net2040-modern-929a783b-M6');
  });

  it('never collapses offline rows in the exceptions-first view (offline is an exception there)', () => {
    // No chainVerdictContext here, so the attention filter lists nothing yet
    // ("not yet evaluated"); the point is that the collapse toggle is absent.
    const html = renderToString(<StatsNodeTable nodes={[live, stale]} bestBlocks={{}} pageSize={25} exceptionsFirst />);
    expect(html).not.toContain('Offline / stale (');
  });

  it('offers a sync-mode chip per reported mode and a copy button for the node name', () => {
    const html = renderToString(
      <StatsNodeTable nodes={[makeNode({ syncMode: 'snap' }), makeNode({ name: 'b', syncMode: 'full' })]} bestBlocks={{}} pageSize={25} />
    );
    expect(html).toContain('>snap</button>');
    expect(html).toContain('>full</button>');
    expect(html).toContain('aria-label="Copy node name node-a"');
  });
});

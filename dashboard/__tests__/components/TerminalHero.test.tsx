/**
 * Unit tests for the TerminalHero component (Issue #77).
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import TerminalHero from '@/components/TerminalHero';

describe('TerminalHero', () => {
  const baseNodes = [
    { id: '1', name: 'prod-gp5-mainnet', blockHeight: 13314300, peerCount: 9, syncPercent: 99.9, status: 'healthy' },
    { id: '2', name: 'test-erigon-mainnet', blockHeight: 12258527, peerCount: 2, syncPercent: 92, status: 'syncing' },
    { id: '3', name: 'test-nm-mainnet', blockHeight: 84607, peerCount: 0, syncPercent: 0, status: 'offline' },
  ];

  it('renders the headline and terminal chrome', () => {
    const html = renderToStaticMarkup(
      <TerminalHero
        totalNodes={3}
        healthyNodes={1}
        syncingNodes={1}
        offlineNodes={1}
        healthScore={95}
        nodes={baseNodes}
        secondsAgo={12}
      />,
    );
    expect(html).toContain('SkyNet');
    expect(html).toContain('Network Health');
    expect(html).toContain('skynet fleet status');
    expect(html).toContain('skynet — zsh');
  });

  it('renders live node rows with syntax highlighting markers', () => {
    const html = renderToStaticMarkup(
      <TerminalHero
        totalNodes={3}
        healthyNodes={1}
        syncingNodes={1}
        offlineNodes={1}
        healthScore={95}
        nodes={baseNodes}
        secondsAgo={12}
      />,
    );
    expect(html).toContain('prod-gp5-mainnet');
    expect(html).toContain('test-erigon-mainnet');
    expect(html).toContain('test-nm-mainnet');
    expect(html).toContain('synced');
    expect(html).toContain('syncing 92%');
    expect(html).toContain('behind');
  });

  it('shows a fallback when no nodes are available', () => {
    const html = renderToStaticMarkup(
      <TerminalHero
        totalNodes={0}
        healthyNodes={0}
        syncingNodes={0}
        offlineNodes={0}
        healthScore={0}
        nodes={[]}
        secondsAgo={null}
      />,
    );
    expect(html).toContain('waiting for node telemetry');
    expect(html).toContain('—');
  });
});

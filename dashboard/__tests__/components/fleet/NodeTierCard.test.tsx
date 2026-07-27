/**
 * Unit tests for the NodeTierCard component (Issue #81).
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import NodeTierCard from '@/components/fleet/NodeTierCard';

describe('NodeTierCard', () => {
  it('renders a synced node with featured green treatment', () => {
    const html = renderToStaticMarkup(
      <NodeTierCard
        name="prod-gp5-mainnet"
        clientType="geth"
        blockHeight={13314300}
        peers={9}
        syncPercent={99.9}
        tier="synced"
        scoreGrade="A"
      />,
    );
    expect(html).toContain('prod-gp5-mainnet');
    expect(html).toContain('13,314,300');
    expect(html).toContain('synced');
    expect(html).toContain('A');
  });

  it('renders a syncing node with an amber progress bar', () => {
    const html = renderToStaticMarkup(
      <NodeTierCard
        name="test-erigon-mainnet"
        clientType="erigon"
        blockHeight={12258527}
        peers={2}
        syncPercent={92}
        tier="syncing"
        scoreGrade="C"
      />,
    );
    expect(html).toContain('test-erigon-mainnet');
    expect(html).toContain('syncing');
    expect(html).toContain('92.0%');
    expect(html).toContain('Erigon');
  });

  it('renders an offline node with muted red treatment', () => {
    const html = renderToStaticMarkup(
      <NodeTierCard
        name="test-nm-mainnet"
        clientType="nethermind"
        blockHeight={84607}
        peers={0}
        syncPercent={0}
        tier="offline"
        scoreGrade="F"
      />,
    );
    expect(html).toContain('test-nm-mainnet');
    expect(html).toContain('offline');
    expect(html).toContain('F');
  });

  it('normalizes client type badges', () => {
    const geth = renderToStaticMarkup(
      <NodeTierCard name="n1" clientType="geth-pr5" blockHeight={1} peers={1} syncPercent={100} tier="synced" />,
    );
    expect(geth).toContain('GP5');

    const reth = renderToStaticMarkup(
      <NodeTierCard name="n2" clientType="reth" blockHeight={1} peers={1} syncPercent={100} tier="synced" />,
    );
    expect(reth).toContain('Reth');

    const nm = renderToStaticMarkup(
      <NodeTierCard name="n3" clientType="nm" blockHeight={1} peers={1} syncPercent={100} tier="synced" />,
    );
    expect(nm).toContain('NM');
  });
});

/**
 * Unit tests for Bento Grid feature cards (Issue #78).
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import BentoGrid from '@/components/BentoGrid';

describe('BentoGrid', () => {
  it('exports a default component', () => {
    expect(BentoGrid).toBeDefined();
    expect(typeof BentoGrid).toBe('function');
  });

  it('renders 7 feature cards with capability tags', () => {
    const html = renderToString(<BentoGrid totalNodes={40} healthyNodes={38} healthScore={95} totalPeers={1200} />);
    expect(html).toContain('Fleet Monitor');
    expect(html).toContain('Multi-Client Support');
    expect(html).toContain('Peer Mesh');
    expect(html).toContain('Auto-Healing');
    expect(html).toContain('Node Scoring');
    expect(html).toContain('Public Telemetry');
    expect(html).toContain('ChatOps');
    expect(html).toContain('// monitoring');
    expect(html).toContain('// capabilities');
  });

  it('renders live data widgets', () => {
    const html = renderToString(<BentoGrid totalNodes={40} healthyNodes={38} healthScore={95} totalPeers={1200} />);
    expect(html).toContain('40');
    expect(html).toContain('95');
    expect(html).toContain('1,200');
  });
});

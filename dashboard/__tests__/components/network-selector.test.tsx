/**
 * Tests for components/stats/NetworkSelector (#767 theme consistency).
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import NetworkSelector from '@/components/stats/NetworkSelector';

describe('NetworkSelector', () => {
  it('#767: uses theme-aware selected dot color instead of hardcoded bg-white', () => {
    const html = renderToString(
      <NetworkSelector
        chainIds={[50, 51]}
        selected={50}
        onChange={vi.fn()}
      />
    );
    expect(html).not.toContain('bg-white');
    expect(html).toContain('bg-[var(--text-primary)]');
  });

  it('renders a native select when more than four options are available', () => {
    const html = renderToString(
      <NetworkSelector
        chainIds={[50, 51, 5151, 999, 998]}
        selected="all"
        onChange={vi.fn()}
      />
    );
    expect(html).toContain('<select');
  });

  it('renders segmented buttons for four or fewer options', () => {
    const html = renderToString(
      <NetworkSelector
        chainIds={[50, 51, 5151]}
        selected="all"
        onChange={vi.fn()}
      />
    );
    expect(html).not.toContain('<select');
    expect(html).toContain('role="group"');
  });
});

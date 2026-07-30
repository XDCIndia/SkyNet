/**
 * Unit tests for VersionDistribution (#889).
 *
 * The fetch used to `.catch(() => {})`: a failed request left `data` at its
 * empty-array default and rendered the exact same "No data available." copy
 * as a genuinely empty fleet — indistinguishable from each other. These
 * tests cover the prop-driven (propData) path only, matching the existing
 * NodeComparison.test.tsx precedent — no jsdom in this project, so the
 * fetch-driven `useEffect` path (which needs a DOM/fetch mock) is not
 * exercised here.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import VersionDistribution from '@/app/fleet/components/VersionDistribution';

describe('VersionDistribution', () => {
  it('renders the version breakdown when given data', () => {
    const html = renderToStaticMarkup(
      <VersionDistribution
        data={[
          { clientType: 'gp5', clientVersion: 'v2.6.8', count: 10 },
          { clientType: 'erigon', clientVersion: 'v2.60.0', count: 5 },
        ]}
      />
    );
    expect(html).toContain('Client Version Distribution');
    expect(html).toContain('gp5');
    expect(html).toContain('erigon');
    expect(html).not.toContain('No version data available');
  });

  it('renders the empty state, not silent blankness, when given zero buckets', () => {
    const html = renderToStaticMarkup(<VersionDistribution data={[]} />);
    expect(html).toContain('No version data available.');
  });
});

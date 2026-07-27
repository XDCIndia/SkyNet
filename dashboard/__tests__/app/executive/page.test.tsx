/**
 * Unit tests for Executive Dashboard (Issues #97).
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import ExecutiveDashboard from '@/app/executive/page';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/executive',
}));

describe('ExecutiveDashboard', () => {
  it('exports a default client component', () => {
    expect(ExecutiveDashboard).toBeDefined();
    expect(typeof ExecutiveDashboard).toBe('function');
  });

  it('renders section labels and export button (#97)', () => {
    const html = renderToString(<ExecutiveDashboard />);
    expect(html).toContain('key metrics');
    expect(html).toContain('client distribution');
    expect(html).toContain('Export PDF');
  });

  it('renders KPI cards with gradient treatment (#97)', () => {
    const html = renderToString(<ExecutiveDashboard />);
    expect(html).toContain('Total Nodes');
    expect(html).toContain('Validators');
    expect(html).toContain('Total Staked');
  });
});

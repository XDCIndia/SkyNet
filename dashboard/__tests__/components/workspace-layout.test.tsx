import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ pathname: '/stats' }));
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname }));
vi.mock('@/components/Sidebar', () => ({ default: () => <aside aria-label="Operator navigation" /> }));
vi.mock('@/components/SkipLink', () => ({ default: () => <a href="#main-content">Skip to main content</a> }));
vi.mock('@/components/BroadcastBanner', () => ({ default: () => null }));
vi.mock('@/components/GlobalSearch', () => ({ default: () => <input aria-label="Find an entity" /> }));
vi.mock('@/components/ui/ConnectionIndicator', () => ({ default: () => null }));
import DashboardLayout from '@/components/DashboardLayout';

describe('workspace shell', () => {
  it('keeps one main landmark and one menu when a page retains its wrapper', () => {
    state.pathname = '/stats';
    const html = renderToStaticMarkup(<DashboardLayout><DashboardLayout><h1>Live stats</h1></DashboardLayout></DashboardLayout>);
    expect(html.match(/<main\b/g)).toHaveLength(1);
    expect(html.match(/<aside\b/g)).toHaveLength(1);
    expect(html.match(/id="main-content"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Breadcrumb"');
    expect(html).toContain('Find your next view');
  });

  it.each(['/status', '/snapshots', '/share/example', '/validator/0x123/scorecard'])('keeps %s free of operator polling and navigation', pathname => {
    state.pathname = pathname;
    const content = pathname === '/status' || pathname === '/snapshots' ? <main><h1>Public report</h1></main> : <h1>Public report</h1>;
    const html = renderToStaticMarkup(<DashboardLayout>{content}</DashboardLayout>);
    expect(html.match(/<main\b/g)).toHaveLength(1);
    expect(html).not.toContain('Operator navigation');
    expect(html).not.toContain('Find an entity');
  });
});

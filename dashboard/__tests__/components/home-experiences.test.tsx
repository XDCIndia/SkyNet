import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ pathname: '/' }));
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname }));
vi.mock('next/link', () => ({ default: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props} /> }));
vi.mock('@/components/home/ClassicHomePage', () => ({ default: () => <h1>Retained home content</h1> }));
vi.mock('@/app/stats/observatory/page', () => ({
  default: async ({ searchParams }: { searchParams?: Promise<{ net?: string; client?: string; country?: string }> }) => {
    const params = await searchParams;
    return <h1 data-net={params?.net} data-client={params?.client} data-country={params?.country}>Latest Observatory</h1>;
  },
}));
vi.mock('@/components/Sidebar', () => ({ default: () => <aside aria-label="Operator navigation" /> }));
vi.mock('@/components/SkipLink', () => ({ default: () => <a href="#main-content">Skip to main content</a> }));
vi.mock('@/components/BroadcastBanner', () => ({ default: () => <div>Operator announcements</div> }));
vi.mock('@/components/GlobalSearch', () => ({ default: () => <input aria-label="Find an entity" /> }));
vi.mock('@/components/ui/ConnectionIndicator', () => ({ default: () => null }));
vi.mock('@/components/WorkspaceHeader', () => ({ default: () => <header>Workspace tools</header> }));
vi.mock('@/components/legacy/LegacyDashboardLayout', () => ({
  default: ({ children }: { children: React.ReactNode }) => <main id="main-content" data-shell="legacy">{children}</main>,
}));

import LatestHome, { metadata, revalidate } from '@/app/page';
import ObservatoryRoute from '@/app/stats/observatory/page';
import OldHome from '@/app/old/page';
import V2Home from '@/app/v2/page';
import V2Layout from '@/app/v2/layout';
import DashboardLayout from '@/components/DashboardLayout';
import ExperienceSwitcher from '@/components/ExperienceSwitcher';
import { filterWorkspacePages, getWorkspacePage } from '@/lib/workspace-pages';

describe('retained home experiences', () => {
  it('uses the Observatory loader for country investigations and forwards all filters', async () => {
    const searchParams = Promise.resolve({ net: '2040', client: 'Besu', country: 'India' });
    const route = await LatestHome({ searchParams });
    expect(route.type).toBe(ObservatoryRoute);
    expect(route.props).toMatchObject({ searchParams });
    const html = renderToStaticMarkup(await ObservatoryRoute({ searchParams }));
    expect(html).toContain('Latest Observatory');
    expect(html).toContain('data-net="2040"');
    expect(html).toContain('data-client="Besu"');
    expect(html).toContain('data-country="India"');
    expect(metadata.title).toContain('Network Observatory');
    expect(revalidate).toBe(10);
  });

  it.each([{ classic: '1' }, { view: 'attention' }])('retains the investigation loader for %o', async params => {
    const route = await LatestHome({ searchParams: Promise.resolve(params) });
    expect(route.type).toBe(ObservatoryRoute);
  });

  it.each([
    ['/old', OldHome],
    ['/v2', V2Home],
  ] as const)('keeps %s on retained home content when the default home changes', (_path, Home) => {
    const html = renderToStaticMarkup(<Home />);
    expect(html).toContain('Retained home content');
    expect(html).not.toContain('Latest Observatory');
  });

  it('does not apply alternate-grid styles to the retained V2 home', () => {
    state.pathname = '/v2';
    const html = renderToStaticMarkup(<V2Layout><V2Home /></V2Layout>);
    expect(html).toContain('Retained home content');
    expect(html).not.toContain('v2-workspace');
  });

  it.each(['/v2/alternative', '/v2/nodes'])('retains alternate styling for %s', pathname => {
    state.pathname = pathname;
    const html = renderToStaticMarkup(<V2Layout><h1>Alternative view</h1></V2Layout>);
    expect(html).toContain('class="v2-workspace"');
  });

  it.each(['/', '/stats/observatory'])('gives %s one monitor landmark without operator polling components', pathname => {
    state.pathname = pathname;
    const html = renderToStaticMarkup(<DashboardLayout><DashboardLayout><h1>Latest Observatory</h1></DashboardLayout></DashboardLayout>);
    expect(html.match(/<main\b/g)).toHaveLength(1);
    expect(html.match(/id="main-content"/g)).toHaveLength(1);
    expect(html).toContain('Skip to main content');
    expect(html).not.toContain('Operator navigation');
    expect(html).not.toContain('Operator announcements');
    expect(html).not.toContain('Find an entity');
    expect(html).not.toContain('Workspace tools');
  });

  it('keeps V1 on its legacy shell with a path back to each experience', () => {
    state.pathname = '/old';
    const html = renderToStaticMarkup(<DashboardLayout><DashboardLayout><OldHome /></DashboardLayout></DashboardLayout>);
    expect(html.match(/<main\b/g)).toHaveLength(1);
    expect(html).toContain('data-shell="legacy"');
    expect(html).toContain('Retained home content');
    expect(html).not.toContain('Operator navigation');
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/v2"');
    expect(html).toMatch(/<a[^>]*href="\/old"[^>]*aria-current="page"/);
  });

  it('keeps V2 in the existing operator workspace shell', () => {
    state.pathname = '/v2';
    const html = renderToStaticMarkup(<DashboardLayout><V2Home /></DashboardLayout>);
    expect(html.match(/<main\b/g)).toHaveLength(1);
    expect(html).toContain('Operator navigation');
    expect(html).toContain('Workspace tools');
    expect(html).toContain('Retained home content');
    expect(html).not.toContain('data-shell="legacy"');
  });

  it('lists each retained version once with distinct navigation context', () => {
    const pages = filterWorkspacePages('');
    expect(new Set(pages.map(page => page.path)).size).toBe(pages.length);
    for (const route of ['/', '/old', '/v2', '/v2/alternative']) {
      expect(pages.filter(page => page.path === route)).toHaveLength(1);
    }
    expect(getWorkspacePage('/').title).toBe('XDC Observatory');
    expect(getWorkspacePage('/old').title).toBe('V1 classic');
    expect(getWorkspacePage('/v2').title).toBe('V2 workspace');
    expect(getWorkspacePage('/v2/alternative').title).toBe('Alternative overview');
    expect(getWorkspacePage('/v2/nodes/example').title).toBe('Node details');
  });

  it.each([
    ['latest', '/'],
    ['v2', '/v2'],
    ['v1', '/old'],
  ] as const)('identifies the %s experience in version navigation', (current, href) => {
    const html = renderToStaticMarkup(<ExperienceSwitcher current={current} />);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toContain(`href="${href}" aria-current="page"`);
  });
});

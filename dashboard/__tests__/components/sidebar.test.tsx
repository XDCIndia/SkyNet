/**
 * Regression test for #389: the mobile theme toggle in components/Sidebar.tsx
 * read `theme` from next-themes directly, so the server (theme === undefined)
 * and the client (theme resolved synchronously, e.g. 'dark') rendered
 * different aria-labels/icons and React reported a hydration mismatch.
 *
 * The fix gates the theme-dependent markup behind a `mounted` flag, so the
 * first client render must be identical to the server render. This test
 * simulates the worst case — next-themes already returning 'dark' on the
 * very first render — and asserts the markup is still theme-neutral.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock('next-themes', () => ({
  useTheme: () => ({ theme: 'dark', resolvedTheme: 'dark', setTheme: vi.fn() }),
}));

import Sidebar from '@/components/Sidebar';

describe('Sidebar mobile theme toggle hydration (#389)', () => {
  it('renders theme-neutral markup on first render even when the client theme is already resolved', () => {
    const html = renderToString(<Sidebar />);
    // Must not leak the resolved client theme into the initial markup.
    expect(html).not.toContain('Current theme: dark');
    expect(html).not.toContain('Current theme: undefined');
    // Neutral placeholder label/icon matches what the server renders.
    expect(html).toContain('aria-label="Change theme"');
  });
});

describe('Sidebar navigation (#769/#770/#82)', () => {
  it('renders the navigation groups and items', () => {
    const html = renderToString(<Sidebar />);
    expect(html).toContain('// monitor');
    expect(html).toContain('Stats');
    expect(html).toContain('Alerts');
    expect(html).toContain('Main navigation');
  });

  it('uses Precision Darkness monospace section labels (#82)', () => {
    const html = renderToString(<Sidebar />);
    expect(html).toContain('// monitor');
    expect(html).toContain('// respond');
    expect(html).toContain('// analyze');
    expect(html).toContain('// operate');
    expect(html).toContain('// public');
  });

  it('#769/#770: SidebarContent is a stable top-level component (renders without re-mounting the whole tree)', () => {
    // The fix is structural: SidebarContent is no longer defined inside the
    // Sidebar function. A successful server render with the expected static
    // elements proves the extraction compiles and the panel structure is intact.
    const html = renderToString(<Sidebar />);
    expect(html).toContain('aria-label="Main navigation"');
    expect(html).toContain('aria-label="Collapse sidebar"');
    expect(html).toContain('XDC SkyNet');
  });
});

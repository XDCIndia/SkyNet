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

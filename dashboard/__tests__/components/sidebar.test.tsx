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
import fs from 'fs';
import path from 'path';
import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { getNextTheme, formatThemeLabel } from '@/lib/theme-cycle';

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

describe('theme cycle (#868): decision uses `theme`, not `resolvedTheme`', () => {
  // Before the fix, the desktop toggle's if/else keyed off `resolvedTheme` —
  // next-themes' OS-resolved appearance — so on a dark-mode OS, `theme ===
  // 'system'` produced `resolvedTheme === 'dark'`, the 'dark' branch matched
  // first, and the click set 'light'. Explicit 'dark' was unreachable. The
  // fix (lib/theme-cycle.ts) decides purely from `theme`, so it does not even
  // accept a resolvedTheme argument — the six cases below (three starting
  // states x both OS appearances) prove the OS preference cannot change the
  // outcome, which is the actual regression check for #868.
  //
  // This project's vitest environment is 'node' (no jsdom/testing-library —
  // see the top-of-file comment in stats-node-table.test.tsx for the same
  // constraint), so interactive click behaviour is verified via this
  // extracted pure helper rather than a simulated DOM click, mirroring how
  // paginateNodes is tested for StatsNodeTable.
  it.each([
    ['dark', 'dark', 'light'],
    ['dark', 'light', 'light'],
    ['light', 'dark', 'system'],
    ['light', 'light', 'system'],
    ['system', 'dark', 'dark'],
    ['system', 'light', 'dark'],
  ] as const)(
    'theme=%s with OS resolvedTheme=%s -> next theme is %s',
    (theme, _osResolvedTheme, expected) => {
      expect(getNextTheme(theme)).toBe(expected);
    }
  );

  it('reaches explicit dark from system regardless of what resolvedTheme is', () => {
    expect(getNextTheme('system')).toBe('dark');
  });

  it('falls back to the start of the cycle for an unset/unrecognized theme', () => {
    expect(getNextTheme(undefined)).toBe('dark');
    expect(getNextTheme(null)).toBe('dark');
  });

  it('both the desktop and mobile toggles delegate to the single shared getNextTheme helper', () => {
    // Regression guard for the actual defect described in #868: the desktop
    // and mobile toggles had independently duplicated cycle logic and
    // diverged (mobile was correct, desktop was not). Source inspection
    // confirms both onClick sites now call the one shared implementation
    // instead of re-deriving their own — the divergence itself was the bug.
    const source = fs.readFileSync(
      path.join(process.cwd(), 'components/Sidebar.tsx'),
      'utf8'
    );
    const callSites = source.match(/setTheme\(getNextTheme\(theme\)\)/g) ?? [];
    expect(callSites).toHaveLength(2);
    // No leftover independent cycle-array logic from either toggle.
    expect(source).not.toContain("['dark', 'light', 'system']");
  });
});

/**
 * #871: after switching to Light, the selector showed "System" and a further
 * click appeared "stuck" in Light. #868 (above) already fixed the *decision*
 * (getNextTheme correctly reaches every state, including explicit 'dark');
 * re-testing the reported steps against that fix shows the click behaviour
 * is correct — dark -> light -> system -> dark, verified above. What's still
 * true: from 'light', one click legitimately lands on 'system', not 'dark'
 * (one more click is needed), and — worse — on a light-mode OS, 'system'
 * *resolves* to the same appearance as 'light', so that click produces no
 * visible change at all. A bare "System" label reads as identical in
 * meaning to "Light" in that situation, which is the reported "stuck"
 * sensation.
 *
 * formatThemeLabel fixes this by naming the resolved appearance inline
 * whenever the setting is 'system', so it can never be mistaken for the
 * appearance it happens to currently render as.
 */
describe('formatThemeLabel (#871): system is never mistaken for its resolved appearance', () => {
  it('labels explicit dark/light plainly, regardless of resolvedTheme', () => {
    expect(formatThemeLabel('dark', 'dark')).toBe('Dark');
    expect(formatThemeLabel('light', 'light')).toBe('Light');
  });

  it('names the resolved appearance inline when the setting is system', () => {
    expect(formatThemeLabel('system', 'light')).toBe('System (Light)');
    expect(formatThemeLabel('system', 'dark')).toBe('System (Dark)');
  });

  it('is textually distinguishable from the theme it currently resolves to', () => {
    // The actual regression: on a light-mode OS, 'system' must never render
    // a label equal to the plain 'light' label — that equality is exactly
    // what made the click feel like a no-op.
    expect(formatThemeLabel('system', 'light')).not.toBe(formatThemeLabel('light', 'light'));
    expect(formatThemeLabel('system', 'dark')).not.toBe(formatThemeLabel('dark', 'dark'));
  });

  it('falls back to system-resolved-light for an unset/unrecognized theme', () => {
    expect(formatThemeLabel(undefined, 'light')).toBe('System (Light)');
    expect(formatThemeLabel(null, 'dark')).toBe('System (Dark)');
  });

  it('both toggles delegate to the single shared formatThemeLabel helper', () => {
    // Mirrors the getNextTheme call-site guard above (#868's actual defect
    // was the two toggles diverging) — the label must come from one place
    // too, not two independently-written label strings.
    const source = fs.readFileSync(
      path.join(process.cwd(), 'components/Sidebar.tsx'),
      'utf8'
    );
    const callSites = source.match(/formatThemeLabel\(/g) ?? [];
    expect(callSites.length).toBeGreaterThanOrEqual(2);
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

  it('#82: restoring persisted collapse state does not crash SSR and defaults to expanded', () => {
    // The collapsed flag now survives reloads via localStorage
    // ("skynet-sidebar-collapsed"), but — mirroring the #389 hydration fix
    // above — it is restored in a post-mount effect, never read during the
    // initial render. renderToString has no `window`/`localStorage` at all,
    // so this also guards against a regression where the restore logic moved
    // into a lazy useState initializer and started touching localStorage
    // during SSR.
    const html = renderToString(<Sidebar />);
    expect(html).toContain('w-[220px]');
    expect(html).not.toContain('w-[68px]');
  });

  it('#82: live node/peer count badges are absent until the health poll resolves', () => {
    // totalNodes/totalPeers arrive from an effect-driven fetch
    // (/api/v1/network/health), which never runs during renderToString —
    // networkHealth stays null, so the nav must render without a stray badge
    // for the Nodes/Peers items on the very first (server) render. The
    // node/peer badge className combo (rounded-full + bg-hover + text-tertiary)
    // is distinct from the "Public" tag (rounded-xl + text-muted) and the
    // alert/issue badges (bg-critical), so its absence is a reliable signal
    // that the conditional badge JSX didn't render.
    const html = renderToString(<Sidebar />);
    expect(html).toContain('SkyNet Nodes');
    expect(html).toContain('Peers');
    expect(html).not.toContain('rounded-full bg-[var(--bg-hover)] text-[var(--text-tertiary)]');
  });
});

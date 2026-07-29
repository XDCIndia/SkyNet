/**
 * Shared theme-cycling helper (#868).
 *
 * Both the desktop and mobile theme toggles in components/Sidebar.tsx must
 * decide the next theme, and both must decide it off the *stored* setting
 * (`theme`: 'dark' | 'light' | 'system' | undefined), never off next-themes'
 * `resolvedTheme` — resolvedTheme collapses 'system' into whatever the OS
 * currently renders, so a decision keyed on it can never distinguish "system
 * that currently looks dark" from "explicit dark", and the 'dark' branch of
 * a naive if/else chain becomes unreachable whenever the OS is dark.
 *
 * Before #868 the desktop toggle keyed off resolvedTheme and the mobile
 * toggle keyed off theme independently (duplicated array-cycle logic) — they
 * happened to diverge, which is exactly how the desktop bug shipped
 * unnoticed. This helper is the single implementation both toggles call.
 */

export const THEME_CYCLE = ['dark', 'light', 'system'] as const;

export type ThemeSetting = (typeof THEME_CYCLE)[number];

/**
 * Given the current stored theme setting, return the next one in the cycle:
 * dark -> light -> system -> dark -> ...
 *
 * Deliberately takes only `theme` (never `resolvedTheme`) so the result is
 * identical regardless of the OS's current appearance — that OS-independence
 * is the fix for #868, not an incidental property of the implementation.
 */
export function getNextTheme(theme: string | undefined | null): ThemeSetting {
  const currentIndex = THEME_CYCLE.indexOf((theme as ThemeSetting) ?? 'system');
  const safeIndex = currentIndex === -1 ? THEME_CYCLE.length - 1 : currentIndex;
  // (safeIndex + 1) % THEME_CYCLE.length is always within [0, length), so the
  // lookup can never be undefined — noUncheckedIndexedAccess just can't prove
  // that from a computed index.
  return THEME_CYCLE[(safeIndex + 1) % THEME_CYCLE.length] as ThemeSetting;
}

/**
 * Shared theme-label helper (#871).
 *
 * #868 fixed the cycle *decision* (getNextTheme above); this fixes the cycle
 * being illegible. The cycle order is dark -> light -> system -> dark, so a
 * single click from 'light' lands on 'system', not 'dark' — by design (one
 * more click reaches 'dark'), but a user expecting a straight light/dark
 * toggle reads that as "stuck". It gets worse on a light-mode OS: 'system'
 * *resolves* to the same appearance as 'light', so the click that changed
 * the stored setting produced no visible change at all — indistinguishable
 * from a broken control.
 *
 * The fix is not to reorder the cycle (that just relocates the same
 * ambiguity to a different pair of states, and #868's six-case regression
 * test pins dark->light->system->dark as the intended order). It's to make
 * 'system' impossible to mistake for the appearance it happens to resolve
 * to right now, by naming that resolved appearance inline: "System (Light)"
 * / "System (Dark)" rather than a bare "System" that looks identical to
 * "Light" whenever the OS is light.
 *
 * Both toggles must call this (not reimplement their own label string),
 * mirroring the getNextTheme unification above — the divergence between the
 * two toggles' independently-duplicated logic was the root cause of #868.
 */
export function formatThemeLabel(
  theme: string | undefined | null,
  resolvedTheme: string | undefined | null
): string {
  const normalized = (theme as ThemeSetting) ?? 'system';
  if (normalized === 'system') {
    const resolved = resolvedTheme === 'dark' ? 'Dark' : 'Light';
    return `System (${resolved})`;
  }
  return normalized === 'dark' ? 'Dark' : 'Light';
}

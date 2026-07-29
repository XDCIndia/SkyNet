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

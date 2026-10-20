import tsParser from '@typescript-eslint/parser';
import tsEslintPlugin from '@typescript-eslint/eslint-plugin';
import noHardcodedHex from './eslint-rules/no-hardcoded-hex.js';
import noHardcodedHexInStyle from './eslint-rules/no-hardcoded-hex-in-style.js';
import noHardcodedColor from './eslint-rules/no-hardcoded-color.js';
import noHexInClassnames from './eslint-rules/no-hex-in-classnames.js';
import fontSizeScale from './eslint-rules/font-size-scale.js';
import fontWeightScale from './eslint-rules/font-weight-scale.js';
import iconSizeTokens from './eslint-rules/icon-size-tokens.js';
import borderRadiusTokens from './eslint-rules/border-radius-tokens.js';
import noUndefinedCssVar from './eslint-rules/no-undefined-css-var.js';
import noRawNodeMetrics from './eslint-rules/no-raw-node-metrics.js';
import jsxA11y from 'eslint-plugin-jsx-a11y';

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/.next/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/eslint-rules/**',
    ],
  },
  {
    files: ['**/*.{js,jsx,ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
      },
      globals: {
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        window: 'readonly',
        URLSearchParams: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        confirm: 'readonly',
        alert: 'readonly',
        AbortSignal: 'readonly',
        React: 'readonly',
        JSX: 'readonly',
      },
    },
    plugins: {
      // Registered (but not enabled — see rules below) so that ESLint can
      // resolve `@typescript-eslint/*` rule IDs named in
      // `// eslint-disable-next-line` comments across the test suite (e.g.
      // __tests__/lib/*.test.ts use `@typescript-eslint/no-explicit-any`).
      // Without this, `npx eslint .` fails outright with "Definition for
      // rule '@typescript-eslint/no-explicit-any' was not found" — the
      // flat config never registered the plugin even though
      // @typescript-eslint/parser (and the disable comments that assume
      // its plugin sibling) were already in use. #991.
      '@typescript-eslint': tsEslintPlugin,
      'no-hardcoded-hex': {
        rules: {
          'no-hardcoded-hex': noHardcodedHex,
        },
      },
      'design-system': {
        rules: {
          'no-hex-in-classnames': noHexInClassnames,
          'font-size-scale': fontSizeScale,
          'font-weight-scale': fontWeightScale,
          'icon-size-tokens': iconSizeTokens,
          'border-radius-tokens': borderRadiusTokens,
          'no-hardcoded-color': noHardcodedColor,
          'no-hardcoded-hex-in-style': noHardcodedHexInStyle,
          'no-undefined-css-var': noUndefinedCssVar,
        },
      },
      'skynet-db': { rules: { 'no-raw-node-metrics': noRawNodeMetrics } },
      'jsx-a11y': jsxA11y,
    },
    rules: {
      // A `case` that falls into the next one is almost always a dropped
      // `break`, and it is exactly the kind of damage a keep-both merge
      // conflict resolution causes: main's branch ended with a statement, the
      // incoming branch began with the next `case`, and the `break;` between
      // them vanished at the boundary.
      //
      // That happened in lib/hooks/useWebSocket.ts and blanked /stats in
      // production: `case 'blocks'` fell through into `case 'consensus'`, so
      // every blocks frame was fed to setConsensus() as if it were consensus
      // data. tsc, 4219 tests and the whole lint suite all passed — nothing
      // caught it, because this rule was not enabled.
      //
      // Intentional fall-through is still possible with a `// falls through`
      // comment, which the rule honours.
      'no-fallthrough': 'error',

      // Promoted from 'warn' → 'error' after Track E hex cleanup (META #331).
      // All 1159 violations resolved; zero remaining as of this commit.
      'no-hardcoded-hex/no-hardcoded-hex': 'error',

      // ── design-system guardrails (#631, #147) ───────────────────────────────
      // Local rules in eslint-rules/ enforcing the design tokens from
      // lib/design-tokens.ts (typography #635, color #638, radii #630, icons #629).
      // no-hex-in-classnames is promoted to 'error' now that the #147 sweep is
      // complete; the remaining guardrails stay at 'warn' until their sweeps land.
      'design-system/no-hex-in-classnames': 'error',
      // #83 sweep (2026-08-04): 29 -> 14. The 14 remaining are all
      // text-[10px]/text-[11px] arbitrary sizes with no exact match on the
      // 12/13/14/24 scale (nearest is 12px, a real ~9-20% size change) —
      // left for the owner rather than guessed. Not promotable until those
      // are resolved one way or the other.
      'design-system/font-size-scale': 'warn', // 14 outstanding
      // #83 sweep (2026-08-04): still 61. Every violation is font-semibold/
      // bold/extrabold/black (600-900), and the design system only defines
      // 400/500 — there is no token equivalent for any bolder weight, so
      // "fixing" these would visibly lighten every one of them. Left
      // entirely for an owner design decision; none were touched.
      'design-system/font-weight-scale': 'warn', // 61 outstanding
      // #83 (rescoped): promoted because its backlog is already ZERO — measured
      // 0 warnings across app/ and components/ on 2026-08-03. A rule left at
      // 'warn' after its sweep completes silently reacquires violations, so
      // promoting on reaching zero is what makes the ground won stay won.
      'design-system/icon-size-tokens': 'error',
      // #83 sweep (2026-08-04): 65 -> 17. rounded-lg (8px, matches the nav
      // token exactly) and rounded-2xl (16px override, matches xl/card
      // exactly) were swapped for rounded-nav/rounded-xl — pixel-identical,
      // theme-independent (border-radius isn't driven by a CSS var here).
      // The remaining 17 are bare `rounded` (4px) and `rounded-md` (6px),
      // neither of which has an exact match on the 8/16/9999px scale —
      // left for the owner rather than rounded to the nearest token.
      'design-system/border-radius-tokens': 'warn', // 17 outstanding
      // #907: no-hardcoded-hex only ever matched hex literals — it does
      // not match rgb()/rgba()/hsl()/hsla(), so 34+ files went through
      // that hole using e.g. `rgba(255,255,255,0.06)` (the literal form of
      // --border-subtle). This is a *sibling* to no-hardcoded-hex, not an
      // extension of it: the hex rule is already 'error' with zero
      // violations, and folding the broader color-function net into it at
      // 'error' before that backlog was clean would have broken every
      // deploy. Stays 'warn' until it, too, is clean — remaining
      // violations are documented in the PR body (app/v2/** is out of
      // scope per ADR-002; a handful of echarts chart options render via
      // canvas, where CSS custom properties do not reliably resolve; one
      // hover-state border shade has no equivalent token yet).
      'design-system/no-hardcoded-color': 'warn',
      // #83 audit: sibling to no-hardcoded-color, but for hex literals
      // instead of rgb()/rgba(). no-hardcoded-hex only recognizes a hex
      // Literal whose *immediate* parent is the className/style
      // JSXAttribute itself — one nested further, as a style-object
      // Property value (`style={{ color: '#hex' }}`) or a "theme" object
      // literal, is invisible to it (already documented as a deferred,
      // known gap in __tests__/eslint-rules/design-system-rules.test.ts).
      // 'warn' for the same reason as no-hardcoded-color: not yet clean.
      // Remaining violations are documented in the PR body — mostly
      // echarts chart-option objects (canvas rendering, no CSS custom
      // property support) and Satori-rendered opengraph-image.tsx routes
      // (next/og ImageResponse, same limitation), plus app/global-error.tsx
      // (explicitly cannot depend on globals.css) and app/v2/** (out of
      // scope per ADR-002).
      'design-system/no-hardcoded-hex-in-style': 'warn',
      // #907: a referenced CSS custom property (var(--x)) that is not
      // defined anywhere in app/globals.css never gets caught by the
      // color-literal rules above, since they only look at literal colors.
      // `var(--border-default)` shipped this way in several files.
      // #83 (rescoped): promoted to 'error' — the backlog that kept it at
      // 'warn' has since cleared, measured 0 warnings on 2026-08-03. An
      // undefined custom property renders as *nothing*, so this rule catches
      // a class of silent visual failure the colour-literal rules cannot see:
      // there is no wrong colour to spot, just an absent one.
      'design-system/no-undefined-css-var': 'error',

      // #1097: raw node_metrics SQL belongs in lib/db/queries/. Promoted to
      // error once the readers were migrated (0 hits).
      'skynet-db/no-raw-node-metrics': 'error',

      // ── jsx-a11y (#149) ─────────────────────────────────────────────────────
      // Plugin added Sprint 14; codebase already clean so using 'error' severity
      // (Sprint 10 #321 pattern: use 'warn' only if many violations; <5 found here).
      // Spread recommended ruleset then override two interaction rules to 'warn'
      // because the dashboard has a small number of div/span onClick patterns that
      // require coordinated keyboard-handler refactors (tracked in #111–#120).
      ...jsxA11y.configs.recommended.rules,
      // Override: these two rules have ~2 existing hits; keep as warn to avoid
      // blocking merges while the keyboard-handler work lands.
      'jsx-a11y/click-events-have-key-events': 'warn',
      'jsx-a11y/no-static-element-interactions': 'warn',
    },
  },
  // #1097's rule keeps production SQL in lib/db/queries/. Tests assert on SQL
  // text and mock rows, so they are not readers the rule is meant to catch.
  {
    files: ['__tests__/**'],
    rules: { 'skynet-db/no-raw-node-metrics': 'off' },
  },
];

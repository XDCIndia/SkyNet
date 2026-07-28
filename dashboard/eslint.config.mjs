import tsParser from '@typescript-eslint/parser';
import noHardcodedHex from './eslint-rules/no-hardcoded-hex.js';
import noHexInClassnames from './eslint-rules/no-hex-in-classnames.js';
import fontSizeScale from './eslint-rules/font-size-scale.js';
import fontWeightScale from './eslint-rules/font-weight-scale.js';
import iconSizeTokens from './eslint-rules/icon-size-tokens.js';
import borderRadiusTokens from './eslint-rules/border-radius-tokens.js';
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
        },
      },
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
      'design-system/font-size-scale': 'warn',
      'design-system/font-weight-scale': 'warn',
      'design-system/icon-size-tokens': 'warn',
      'design-system/border-radius-tokens': 'warn',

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
];

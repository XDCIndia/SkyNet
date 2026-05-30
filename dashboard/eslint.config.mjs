import tsParser from '@typescript-eslint/parser';
import noHardcodedHex from './eslint-rules/no-hardcoded-hex.js';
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
      'jsx-a11y': jsxA11y,
    },
    rules: {
      // TODO: Promote to 'error' after Sprint 6 hex cleanup (issue #112).
      // Rule currently set to 'warn' to prevent build failures on ~1156 existing violations.
      // Use `npx eslint --fix` to auto-repair mapped hex values → design tokens.
      'no-hardcoded-hex/no-hardcoded-hex': 'warn',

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

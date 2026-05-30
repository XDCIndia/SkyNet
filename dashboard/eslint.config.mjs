import tsParser from '@typescript-eslint/parser';
import noHardcodedHex from './eslint-rules/no-hardcoded-hex.js';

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
    },
    rules: {
      // TODO: Promote to 'error' after Sprint 6 hex cleanup (issue #112).
      // Rule currently set to 'warn' to prevent build failures on ~1156 existing violations.
      // Use `npx eslint --fix` to auto-repair mapped hex values → design tokens.
      'no-hardcoded-hex/no-hardcoded-hex': 'warn',
    },
  },
];

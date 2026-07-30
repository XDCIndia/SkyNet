import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./lib/test-utils.ts'],
    // Only collect the vitest suites — tests/ holds Playwright specs
    // (playwright.config.ts), which vitest's default glob would mis-collect.
    include: ['__tests__/**/*.test.{ts,tsx}'],
    // #884: __tests__/integration/**/*.integration.test.ts is a SEPARATE
    // opt-in tier (see vitest.integration.config.ts / `npm run
    // test:integration`) against a real disposable Postgres database, not
    // this file's mocked `@/lib/db`/`pg`. Without this exclude, the
    // `*.test.{ts,tsx}` glob above would also match `*.integration.test.ts`
    // and try to run those files here, where `inject('itestDatabaseUrl')`
    // has nothing to read (no globalSetup in this config) and they'd fail —
    // or worse, silently run against mocked `pg`, defeating the entire point
    // of the tier.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.{idea,git,cache,output,temp}/**',
      '__tests__/integration/**',
    ],
    coverage: {
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/',
        'lib/test-utils.ts',
        '**/*.d.ts',
      ],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname),
    },
  },
  // Components are authored for Next.js's automatic JSX runtime; align
  // vitest's esbuild transform so JSX tests run in the node environment.
  esbuild: {
    jsx: 'automatic',
  },
});

import { defineConfig } from 'vitest/config';
import path from 'path';

/**
 * #884 — real-Postgres integration tier, deliberately separate from
 * vitest.config.ts (the default unit tier).
 *
 * Why a separate config/project rather than folding this into the default
 * run:
 *   - The default suite (4687 tests as of this writing) mocks `pg`/`@/lib/db`
 *     globally via lib/test-utils.ts and must stay fast; this tier spins up
 *     a real disposable Postgres database and applies ~225 migrations before
 *     the first assertion runs, which is a multi-second fixed cost no unit
 *     test should ever pay.
 *   - Opt-in via `npm run test:integration` — never picked up by `npm test`
 *     / `vitest` (default `include` below only matches
 *     `__tests__/integration/**`, and vitest.config.ts's default `include`
 *     does match that same tree, so integration files must be EXCLUDED
 *     there — see vitest.config.ts).
 *   - `fileParallelism: false` + `singleFork`: every test file in this tier
 *     either shares the one global disposable database (see
 *     setup/global-setup.ts) or creates its own dedicated one; running two
 *     files concurrently against the shared database would race on shared
 *     tables (e.g. two files both asserting global row counts).
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['__tests__/integration/**/*.integration.test.{ts,tsx}'],
    globalSetup: ['./__tests__/integration/setup/global-setup.ts'],
    setupFiles: ['./__tests__/integration/setup/env-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    teardownTimeout: 30_000,
    fileParallelism: false,
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
    reporters: ['default'],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname),
    },
  },
  // Same rationale as vitest.config.ts: route handlers/components are
  // authored for Next.js's automatic JSX runtime.
  esbuild: {
    jsx: 'automatic',
  },
});

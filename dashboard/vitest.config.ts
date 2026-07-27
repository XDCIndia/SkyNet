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

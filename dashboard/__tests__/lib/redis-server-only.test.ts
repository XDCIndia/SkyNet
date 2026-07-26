import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

// Regression guard for #347: webpack cannot bundle Node.js built-ins pulled in
// by ioredis (node:diagnostics_channel, …) via the import chain
// middleware → lib/rate-limiter → lib/redis → ioredis. The Redis client is a
// server-only module; server code that optionally uses Redis must reach it
// through a webpack-invisible lazy import, and the webpack config must stub
// node:* specifiers for Edge/browser bundles.

const libDir = path.resolve(__dirname, '../../lib');

describe('Redis import boundary (#347)', () => {
  it('marks lib/redis.ts as server-only so client imports fail the build with a clear error', () => {
    const source = readFileSync(path.join(libDir, 'redis.ts'), 'utf8');
    expect(source).toMatch(/^import ['"]server-only['"];?$/m);
    // The server-only marker must be in effect before ioredis is evaluated.
    expect(source.indexOf("'server-only'")).toBeLessThan(
      source.indexOf("from 'ioredis'")
    );
  });

  it('keeps lib/rate-limiter.ts free of any static redis import', () => {
    const source = readFileSync(path.join(libDir, 'rate-limiter.ts'), 'utf8');
    expect(source).not.toMatch(/^import\s+.*from\s+['"]\.\/redis['"]/m);
    expect(source).not.toMatch(/require\(\s*['"]\.\/redis['"]/);
  });

  it('hides the lazy redis import from webpack (webpackIgnore) so it is not traced into Edge/browser bundles', () => {
    const source = readFileSync(path.join(libDir, 'rate-limiter.ts'), 'utf8');
    expect(source).toMatch(
      /import\(\s*\/\* webpackIgnore: true \*\/\s*['"]\.\/redis['"]\s*\)/
    );
  });
});

describe('next.config webpack fallbacks (#347)', () => {
  it('stubs node:* built-ins for Edge and browser bundles', async () => {
    const config = (await import('../../next.config.mjs')).default;
    const webpack = config.webpack;
    expect(typeof webpack).toBe('function');
    if (typeof webpack !== 'function') return;

    const edgeConfig = webpack(
      { resolve: {} },
      { isServer: true, nextRuntime: 'edge' } as Parameters<typeof webpack>[1]
    );
    expect(edgeConfig.resolve.fallback['node:diagnostics_channel']).toBe(false);
    expect(edgeConfig.resolve.fallback['node:net']).toBe(false);
    // ioredis must stay external in every server bundle
    expect(edgeConfig.externals).toContain('ioredis');

    const clientConfig = webpack(
      { resolve: {} },
      { isServer: false, nextRuntime: undefined } as Parameters<typeof webpack>[1]
    );
    expect(clientConfig.resolve.fallback['node:diagnostics_channel']).toBe(false);
  });
});

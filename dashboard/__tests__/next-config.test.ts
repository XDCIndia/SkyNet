import { describe, it, expect } from 'vitest';

// Regression guard for #392: Next.js 15 moved
// experimental.serverComponentsExternalPackages to the top-level
// serverExternalPackages. The deprecated experimental key must not return.

describe('next.config.mjs — serverExternalPackages (#392)', () => {
  it('uses top-level serverExternalPackages instead of the deprecated experimental key', async () => {
    const config = (await import('../next.config.mjs')).default;
    expect(config.serverExternalPackages).toEqual(['ioredis', 'prom-client']);
    expect(config.experimental?.serverComponentsExternalPackages).toBeUndefined();
  });
});

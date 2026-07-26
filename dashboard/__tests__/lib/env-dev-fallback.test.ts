import { describe, it, expect } from 'vitest';
import { allowsInsecureDevFallback } from '@/lib/env';

// #461: the dev-defaults fallback in lib/env must only engage for a clearly
// development/test NODE_ENV. A typo'd or whitespace-padded production value
// (e.g. `NODE_ENV=production `) previously fell through the exact
// `=== 'production'` check and booted with placeholder secrets.

describe('allowsInsecureDevFallback (#461)', () => {
  it('allows the fallback for local development and test', () => {
    expect(allowsInsecureDevFallback('development')).toBe(true);
    expect(allowsInsecureDevFallback('test')).toBe(true);
    expect(allowsInsecureDevFallback(undefined)).toBe(true);
    expect(allowsInsecureDevFallback('')).toBe(true);
  });

  it('refuses the fallback for production', () => {
    expect(allowsInsecureDevFallback('production')).toBe(false);
  });

  it('refuses the fallback for typo’d or padded NODE_ENV values', () => {
    expect(allowsInsecureDevFallback('production ')).toBe(false);
    expect(allowsInsecureDevFallback(' production')).toBe(false);
    expect(allowsInsecureDevFallback('prod')).toBe(false);
    expect(allowsInsecureDevFallback('PRODUCTION')).toBe(false);
  });
});

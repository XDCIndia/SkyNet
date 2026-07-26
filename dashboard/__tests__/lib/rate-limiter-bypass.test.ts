import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  isRateLimitingEnabled,
  _resetBypassWarningLatchForTesting,
} from '@/lib/rate-limiter';

const ORIGINAL_ENV = { ...process.env };

describe('isRateLimitingEnabled (#182)', () => {
  beforeEach(() => {
    _resetBypassWarningLatchForTesting();
    // Start each test from a clean slate; individual tests opt in to env values.
    delete (process.env as Record<string, string | undefined>).ENABLE_RATE_LIMIT;
    delete (process.env as Record<string, string | undefined>).NODE_ENV;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    _resetBypassWarningLatchForTesting();
  });

  it('returns false when NODE_ENV=test (auto-bypass for the test runner)', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
    expect(isRateLimitingEnabled()).toBe(false);
  });

  it('returns false when ENABLE_RATE_LIMIT=false (operator opt-out) in development', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'development';
    process.env.ENABLE_RATE_LIMIT = 'false';
    expect(isRateLimitingEnabled()).toBe(false);
  });

  it('returns false when ENABLE_RATE_LIMIT=false (operator opt-out) in production', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    process.env.ENABLE_RATE_LIMIT = 'false';
    expect(isRateLimitingEnabled()).toBe(false);
  });

  it('returns true by default in development', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'development';
    expect(isRateLimitingEnabled()).toBe(true);
  });

  it('returns true by default in production', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    expect(isRateLimitingEnabled()).toBe(true);
  });

  it('treats any non-"false" string as enabled (truthy/explicit-true safety)', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    process.env.ENABLE_RATE_LIMIT = 'true';
    expect(isRateLimitingEnabled()).toBe(true);
    process.env.ENABLE_RATE_LIMIT = '0'; // not the string 'false'
    expect(isRateLimitingEnabled()).toBe(true);
    process.env.ENABLE_RATE_LIMIT = 'False'; // case-sensitive — only 'false' bypasses
    expect(isRateLimitingEnabled()).toBe(true);
  });

  it('emits a one-time warning when bypassed in production', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    process.env.ENABLE_RATE_LIMIT = 'false';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    isRateLimitingEnabled();
    isRateLimitingEnabled();
    isRateLimitingEnabled();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/RATE_LIMIT_DISABLED/);
    warn.mockRestore();
  });

  it('does NOT warn in development even when bypassed', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'development';
    process.env.ENABLE_RATE_LIMIT = 'false';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    isRateLimitingEnabled();

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does NOT warn when bypassed by NODE_ENV=test', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
    process.env.ENABLE_RATE_LIMIT = 'false';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    isRateLimitingEnabled();

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

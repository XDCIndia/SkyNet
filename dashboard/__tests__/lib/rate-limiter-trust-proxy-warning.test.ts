import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  maybeWarnNoTrustedProxyHops,
  _resetTrustProxyHopsWarningLatchForTesting,
} from '@/lib/rate-limiter';

const ORIGINAL_ENV = { ...process.env };

// #1068: RATE_LIMIT_TRUST_PROXY_HOPS defaults to 0/unset, which silently
// collapses rate limiting into one shared bucket and makes node identity
// recovery permanently unable to verify a peer IP. Before this fix there was
// no startup warning at all — the only precedent (maybeWarnNoRedis) doesn't
// cover this variable. These tests exercise the new warning directly.
describe('maybeWarnNoTrustedProxyHops (#1068)', () => {
  beforeEach(() => {
    _resetTrustProxyHopsWarningLatchForTesting();
    delete (process.env as Record<string, string | undefined>).RATE_LIMIT_TRUST_PROXY_HOPS;
    delete (process.env as Record<string, string | undefined>).NODE_ENV;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    _resetTrustProxyHopsWarningLatchForTesting();
  });

  it('warns in production when RATE_LIMIT_TRUST_PROXY_HOPS is unset', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    maybeWarnNoTrustedProxyHops();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/RATE_LIMIT_TRUST_PROXY_HOPS/);
    warn.mockRestore();
  });

  // The whole point of #1068: staging/dev/CI are exposed exactly like an
  // unconfigured production box, and the failure mode there doesn't point at
  // a missing env var either — unlike maybeWarnNoRedis, this is not gated to
  // NODE_ENV === 'production'.
  it('also warns in development (unlike the production-only Redis warning)', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'development';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    maybeWarnNoTrustedProxyHops();

    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('also warns with NODE_ENV unset entirely', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    maybeWarnNoTrustedProxyHops();

    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('does NOT warn when NODE_ENV=test (unit tests routinely leave this unset on purpose)', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    maybeWarnNoTrustedProxyHops();

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does NOT warn once RATE_LIMIT_TRUST_PROXY_HOPS is configured', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = '1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    maybeWarnNoTrustedProxyHops();

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('treats 0 and a non-numeric value as unconfigured (still warns)', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = '0';
    maybeWarnNoTrustedProxyHops();
    expect(warn).toHaveBeenCalledTimes(1);

    _resetTrustProxyHopsWarningLatchForTesting();
    warn.mockClear();
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = 'nope';
    maybeWarnNoTrustedProxyHops();
    expect(warn).toHaveBeenCalledTimes(1);

    warn.mockRestore();
  });

  it('only warns once (one-time latch) across repeated calls', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    maybeWarnNoTrustedProxyHops();
    maybeWarnNoTrustedProxyHops();
    maybeWarnNoTrustedProxyHops();

    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

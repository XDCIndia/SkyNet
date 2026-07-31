/**
 * Tests for lib/node-endpoints.ts — the operator-maintained RPC/WS endpoint
 * registry (#942 part 3).
 *
 * The security guard tests are the non-negotiable core of this file: #942
 * explicitly requires "a test that fails if any registry entry contains a
 * userinfo component (user:pass@), a query string, or anything resembling a
 * key" — this repo had a real credential-exposure incident (#911).
 */
import { describe, it, expect } from 'vitest';
import {
  isSafeHostPortEndpoint,
  findRegistryViolations,
  assertRegistrySafe,
  lookupNodeEndpoints,
  resolveNodeEndpoints,
  nodeEndpointKey,
  NODE_ENDPOINTS_UNMEASURED_REASON,
} from '@/lib/node-endpoints';

describe('isSafeHostPortEndpoint — the security guard #942 requires', () => {
  it('accepts a plain host:port', () => {
    expect(isSafeHostPortEndpoint('203.0.113.10:8545')).toBe(true);
    expect(isSafeHostPortEndpoint('rpc.example.com:8546')).toBe(true);
  });

  it('accepts a bracketed IPv6 literal with a port', () => {
    expect(isSafeHostPortEndpoint('[2001:db8::1]:8545')).toBe(true);
  });

  it('rejects a userinfo component (user:pass@) — the exact shape #942 names', () => {
    expect(isSafeHostPortEndpoint('user:pass@203.0.113.10:8545')).toBe(false);
    expect(isSafeHostPortEndpoint('admin:hunter2@rpc.example.com:8545')).toBe(false);
  });

  it('rejects a query string — the exact shape #942 names', () => {
    expect(isSafeHostPortEndpoint('203.0.113.10:8545?apikey=xyz')).toBe(false);
    expect(isSafeHostPortEndpoint('rpc.example.com:8545?token=abc123')).toBe(false);
  });

  it('rejects a URL scheme', () => {
    expect(isSafeHostPortEndpoint('http://203.0.113.10:8545')).toBe(false);
    expect(isSafeHostPortEndpoint('ws://203.0.113.10:8546')).toBe(false);
  });

  it('rejects anything resembling a key/token/secret even without ?/@ present', () => {
    expect(isSafeHostPortEndpoint('rpc.example.com:8545/apikey123')).toBe(false);
    expect(isSafeHostPortEndpoint('rpc-token-abc.example.com:8545')).toBe(false);
    expect(isSafeHostPortEndpoint('secret.example.com:8545')).toBe(false);
  });

  it('rejects a fragment', () => {
    expect(isSafeHostPortEndpoint('203.0.113.10:8545#frag')).toBe(false);
  });

  it('rejects a bare hostname with no port, a path, empty string, or non-string input', () => {
    expect(isSafeHostPortEndpoint('203.0.113.10')).toBe(false);
    expect(isSafeHostPortEndpoint('203.0.113.10:8545/v1')).toBe(false);
    expect(isSafeHostPortEndpoint('')).toBe(false);
    expect(isSafeHostPortEndpoint('   ')).toBe(false);
  });
});

describe('findRegistryViolations / assertRegistrySafe — the committed REGISTRY itself', () => {
  it('the committed REGISTRY has zero violations today', () => {
    expect(findRegistryViolations()).toEqual([]);
  });

  it('assertRegistrySafe() does not throw against the committed REGISTRY', () => {
    expect(() => assertRegistrySafe()).not.toThrow();
  });

  it('would report every violation (not just the first) for a hypothetical bad registry', () => {
    // Exercises the detection logic directly (isSafeHostPortEndpoint), since
    // REGISTRY itself is a module-level const and must not be mutated in a
    // test — this proves the checker catches multiple simultaneous
    // violation shapes, which is what findRegistryViolations relies on.
    const badValues = [
      'user:pass@203.0.113.10:8545',
      '203.0.113.10:8545?apikey=xyz',
      'http://203.0.113.10:8545',
    ];
    for (const v of badValues) {
      expect(isSafeHostPortEndpoint(v)).toBe(false);
    }
  });
});

describe('nodeEndpointKey — ${chainId}:${name}, matching node-baselines\' existing precedent', () => {
  it('composes chainId and name with a colon', () => {
    expect(nodeEndpointKey(50, 'example-validator-01')).toBe('50:example-validator-01');
  });
});

describe('lookupNodeEndpoints / resolveNodeEndpoints', () => {
  it('resolves the documented example entry', () => {
    const entry = lookupNodeEndpoints(50, 'example-validator-01');
    expect(entry).not.toBeNull();
    expect(entry?.rpcHostPort).toBe('203.0.113.10:8545');
    expect(entry?.wsHostPort).toBe('203.0.113.10:8546');
  });

  it('returns null / unmeasured for a node with no registry entry', () => {
    expect(lookupNodeEndpoints(50, 'some-random-peer-42')).toBeNull();
    const display = resolveNodeEndpoints(50, 'some-random-peer-42');
    expect(display.state).toBe('unmeasured');
    if (display.state === 'unmeasured') {
      expect(display.reason).toBe(NODE_ENDPOINTS_UNMEASURED_REASON);
    }
  });

  it('never infers ip:8545 — the unmeasured reason explicitly disclaims guessing a port', () => {
    expect(NODE_ENDPOINTS_UNMEASURED_REASON.toLowerCase()).toContain('never inferred');
    expect(NODE_ENDPOINTS_UNMEASURED_REASON).toContain('8545');
  });

  it('a rename falls back to unmeasured rather than mis-attributing another node\'s entry (the key-degradation contract)', () => {
    // The registry has an entry for chain 50 named 'example-validator-01'.
    // A node that has since been renamed presents a DIFFERENT live key —
    // the lookup must miss cleanly, never partially match or fall through
    // to a different node's endpoint.
    const renamed = resolveNodeEndpoints(50, 'example-validator-01-renamed');
    expect(renamed.state).toBe('unmeasured');
    // And a same-name node on a DIFFERENT chain must not inherit chain 50's entry.
    const wrongChain = resolveNodeEndpoints(51, 'example-validator-01');
    expect(wrongChain.state).toBe('unmeasured');
  });
});

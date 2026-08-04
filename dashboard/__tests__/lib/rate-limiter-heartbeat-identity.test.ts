import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getHeartbeatIdentifier, getIdentifierForTier, UNTRUSTED_CLIENT_IP } from '@/lib/rate-limiter';

function reqWith(headers: Record<string, string>): Request {
  return new Request('http://localhost/api/v1/nodes/heartbeat', { headers });
}

const ORIGINAL_TRUST_PROXY_HOPS = process.env.RATE_LIMIT_TRUST_PROXY_HOPS;

afterEach(() => {
  if (ORIGINAL_TRUST_PROXY_HOPS === undefined) {
    delete process.env.RATE_LIMIT_TRUST_PROXY_HOPS;
  } else {
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = ORIGINAL_TRUST_PROXY_HOPS;
  }
});

describe('getHeartbeatIdentifier — x-node-id is never bucket-key material (#1046)', () => {
  it('a rotating x-node-id header no longer mints a fresh bucket for an unauthenticated caller', () => {
    const ids = new Set(
      Array.from({ length: 10 }, (_, i) =>
        getHeartbeatIdentifier(reqWith({ 'x-node-id': `node-${i}` }))
      )
    );
    // No API key and no trusted proxy configured -> every rotation collapses
    // into the same shared IP-based bucket ('ip:untrusted', #1068), not one
    // bucket per asserted node-id.
    expect(ids.size).toBe(1);
  });

  it('x-node-id is ignored even when present alongside a real API key', () => {
    const withNodeA = getHeartbeatIdentifier(reqWith({ 'x-node-id': 'node-a' }), 'real-secret-key');
    const withNodeB = getHeartbeatIdentifier(reqWith({ 'x-node-id': 'node-b' }), 'real-secret-key');
    // Same credential -> same bucket, regardless of what x-node-id claims.
    expect(withNodeA).toBe(withNodeB);
    expect(withNodeA.startsWith('key:')).toBe(true);
  });

  it('a caller cannot widen another node identity by asserting it via x-node-id', () => {
    // An attacker who does not hold node B's real API key cannot borrow
    // node B's bucket just by sending x-node-id: node-b.
    const attacker = getHeartbeatIdentifier(reqWith({ 'x-node-id': 'node-b' })); // no apiKey
    const realNodeB = getHeartbeatIdentifier(reqWith({}), 'node-b-real-secret');
    expect(attacker).not.toBe(realNodeB);
  });

  it('two different real API keys still get two different buckets (per-node limiting preserved)', () => {
    const a = getHeartbeatIdentifier(reqWith({}), 'node-a-secret');
    const b = getHeartbeatIdentifier(reqWith({}), 'node-b-secret');
    expect(a).not.toBe(b);
    expect(a.startsWith('key:')).toBe(true);
    expect(b.startsWith('key:')).toBe(true);
  });

  it('unauthenticated callers fall back to IP-based limiting', () => {
    delete process.env.RATE_LIMIT_TRUST_PROXY_HOPS;
    expect(getHeartbeatIdentifier(reqWith({ 'x-real-ip': '203.0.113.5' }))).toBe(
      `ip:${UNTRUSTED_CLIENT_IP}`
    );
  });

  it('unauthenticated callers get their real IP-based bucket when a trusted proxy is configured', () => {
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = '1';
    expect(getHeartbeatIdentifier(reqWith({ 'x-real-ip': '203.0.113.5' }))).toBe('ip:203.0.113.5');
  });
});

describe('getIdentifierForTier(heartbeat) wiring', () => {
  it('routes through getHeartbeatIdentifier with the apiKey argument', () => {
    const viaHelper = getHeartbeatIdentifier(reqWith({ 'x-node-id': 'anything' }), 'shared-key');
    const viaTier = getIdentifierForTier(reqWith({ 'x-node-id': 'anything' }), 'heartbeat', 'shared-key');
    expect(viaTier).toBe(viaHelper);
  });
});

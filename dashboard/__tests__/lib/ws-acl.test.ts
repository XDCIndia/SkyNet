/**
 * Unit tests for the #503 public-WS-feed policy module (lib/ws-acl.ts):
 * per-key channel ACL, subscribe partitioning, per-IP connection cap and
 * per-IP message rate limit. ws-server.ts self-executes main() and cannot be
 * imported, so all of its authorization decisions live in that module and are
 * exercised here directly.
 */

import { describe, it, expect } from 'vitest';
import {
  WS_PUBLIC_CHANNELS,
  WS_PRIVATE_CHANNELS,
  WS_ALL_CHANNELS,
  isKnownChannel,
  resolveAllowedChannels,
  evaluateApiKeyRow,
  partitionSubscribe,
  WsConnectionTracker,
  checkWsMessageRate,
} from '@/lib/ws-acl';

// =============================================================================
// resolveAllowedChannels
// =============================================================================

describe('resolveAllowedChannels', () => {
  it('anonymous sockets get exactly the public stats channels', () => {
    const allowed = resolveAllowedChannels({ kind: 'anonymous' });
    expect(Array.from(allowed).sort()).toEqual([...WS_PUBLIC_CHANNELS].sort());
  });

  it('master env keys are unrestricted', () => {
    const allowed = resolveAllowedChannels({ kind: 'master' });
    expect(Array.from(allowed).sort()).toEqual([...WS_ALL_CHANNELS].sort());
  });

  it('DB keys get exactly their ws_channels ACL', () => {
    const allowed = resolveAllowedChannels({
      kind: 'api_key',
      wsChannels: ['nodes', 'blocks'],
    });
    expect(Array.from(allowed).sort()).toEqual(['blocks', 'nodes']);
  });

  it('unknown channel names in a DB ACL are dropped (never widen access)', () => {
    const allowed = resolveAllowedChannels({
      kind: 'api_key',
      wsChannels: ['nodes', 'all', 'admin', '; DROP TABLE nodes;--'],
    });
    expect(Array.from(allowed)).toEqual(['nodes']);
  });

  it('NULL/empty ACL yields an empty set', () => {
    expect(resolveAllowedChannels({ kind: 'api_key', wsChannels: null }).size).toBe(0);
    expect(resolveAllowedChannels({ kind: 'api_key', wsChannels: [] }).size).toBe(0);
    expect(resolveAllowedChannels({ kind: 'api_key' }).size).toBe(0);
  });

  it('channel catalogue: every public/private channel is known, and disjoint', () => {
    for (const ch of WS_ALL_CHANNELS) expect(isKnownChannel(ch)).toBe(true);
    expect(isKnownChannel('all')).toBe(false);
    expect(isKnownChannel('')).toBe(false);
    const overlap = WS_PUBLIC_CHANNELS.filter((ch) =>
      (WS_PRIVATE_CHANNELS as readonly string[]).includes(ch)
    );
    expect(overlap).toEqual([]);
  });
});

// =============================================================================
// evaluateApiKeyRow
// =============================================================================

describe('evaluateApiKeyRow', () => {
  it('accepts a ws:read key with a non-empty ACL', () => {
    const verdict = evaluateApiKeyRow({
      permissions: ['ws:read'],
      ws_channels: ['nodes', 'blocks'],
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(Array.from(verdict.allowedChannels).sort()).toEqual(['blocks', 'nodes']);
    }
  });

  it('accepts a wildcard-permission key with an ACL', () => {
    const verdict = evaluateApiKeyRow({
      permissions: ['*'],
      ws_channels: ['metrics'],
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(Array.from(verdict.allowedChannels)).toEqual(['metrics']);
  });

  it('rejects keys without ws:read (even with an ACL set)', () => {
    const verdict = evaluateApiKeyRow({
      permissions: ['heartbeat', 'metrics'],
      ws_channels: ['nodes'],
    });
    expect(verdict).toEqual({ ok: false, reason: 'missing_ws_read' });
  });

  it('rejects ws:read keys with NULL or empty ws_channels (no WS access)', () => {
    expect(evaluateApiKeyRow({ permissions: ['ws:read'], ws_channels: null }))
      .toEqual({ ok: false, reason: 'no_channels' });
    expect(evaluateApiKeyRow({ permissions: ['ws:read'], ws_channels: [] }))
      .toEqual({ ok: false, reason: 'no_channels' });
  });

  it('rejects when the ACL contains only unknown channel names', () => {
    expect(evaluateApiKeyRow({ permissions: ['ws:read'], ws_channels: ['bogus'] }))
      .toEqual({ ok: false, reason: 'no_channels' });
  });

  it('treats NULL permissions as no permissions', () => {
    expect(evaluateApiKeyRow({ permissions: null, ws_channels: ['nodes'] }))
      .toEqual({ ok: false, reason: 'missing_ws_read' });
  });
});

// =============================================================================
// partitionSubscribe
// =============================================================================

describe('partitionSubscribe', () => {
  const anon = resolveAllowedChannels({ kind: 'anonymous' });
  const keyAcl = resolveAllowedChannels({ kind: 'api_key', wsChannels: ['nodes', 'incidents'] });
  const master = resolveAllowedChannels({ kind: 'master' });

  it('grants in-ACL channels and denies the rest', () => {
    const { granted, denied } = partitionSubscribe(keyAcl, ['nodes', 'blocks', 'metrics']);
    expect(granted).toEqual(['nodes']);
    expect(denied.sort()).toEqual(['blocks', 'metrics']);
  });

  it('anonymous sockets are denied private ops channels', () => {
    const { granted, denied } = partitionSubscribe(anon, ['nodes', 'metrics', 'health']);
    expect(granted).toEqual(['nodes']);
    expect(denied.sort()).toEqual(['health', 'metrics']);
  });

  it("'all' expands to the caller's allowed set — never wider", () => {
    expect(partitionSubscribe(anon, ['all']).granted.sort())
      .toEqual([...WS_PUBLIC_CHANNELS].sort());
    expect(partitionSubscribe(keyAcl, ['all']).granted.sort())
      .toEqual(['incidents', 'nodes']);
    expect(partitionSubscribe(master, ['all']).granted.sort())
      .toEqual([...WS_ALL_CHANNELS].sort());
    expect(partitionSubscribe(anon, ['all']).denied).toEqual([]);
  });

  it('unknown channel names are denied', () => {
    const { granted, denied } = partitionSubscribe(master, ['nodes', 'n0des']);
    expect(granted).toEqual(['nodes']);
    expect(denied).toEqual(['n0des']);
  });

  it('dedupes repeated channels', () => {
    const { granted } = partitionSubscribe(master, ['nodes', 'nodes', 'all']);
    expect(granted.filter((ch) => ch === 'nodes')).toHaveLength(1);
  });

  it('empty request grants and denies nothing', () => {
    expect(partitionSubscribe(master, [])).toEqual({ granted: [], denied: [] });
  });
});

// =============================================================================
// WsConnectionTracker — per-IP concurrent connection cap
// =============================================================================

describe('WsConnectionTracker', () => {
  it('allows up to maxPerIp concurrent connections, then refuses', () => {
    const tracker = new WsConnectionTracker(2);
    expect(tracker.tryAcquire('203.0.113.1')).toBe(true);
    expect(tracker.tryAcquire('203.0.113.1')).toBe(true);
    expect(tracker.tryAcquire('203.0.113.1')).toBe(false);
    expect(tracker.count('203.0.113.1')).toBe(2);
  });

  it('tracks IPs independently', () => {
    const tracker = new WsConnectionTracker(1);
    expect(tracker.tryAcquire('203.0.113.1')).toBe(true);
    expect(tracker.tryAcquire('203.0.113.2')).toBe(true);
    expect(tracker.tryAcquire('203.0.113.1')).toBe(false);
  });

  it('release frees a slot; releasing an unknown IP is a safe no-op', () => {
    const tracker = new WsConnectionTracker(1);
    tracker.release('203.0.113.9'); // no-op, must not throw or go negative
    expect(tracker.count('203.0.113.9')).toBe(0);

    expect(tracker.tryAcquire('203.0.113.1')).toBe(true);
    tracker.release('203.0.113.1');
    expect(tracker.count('203.0.113.1')).toBe(0);
    expect(tracker.tryAcquire('203.0.113.1')).toBe(true);
  });
});

// =============================================================================
// checkWsMessageRate — per-IP inbound message rate limit
// =============================================================================

describe('checkWsMessageRate', () => {
  it('allows up to the wsMessage tier limit, then limits with a retryAfter', () => {
    // Unique IP per test: the underlying limiter store is module-level.
    const ip = '198.51.100.77';
    // Default tier: 120 messages / 60s (WS_RATE_LIMIT_MESSAGES).
    for (let i = 0; i < 120; i++) {
      expect(checkWsMessageRate(ip).limited).toBe(false);
    }
    const limited = checkWsMessageRate(ip);
    expect(limited.limited).toBe(true);
    expect(limited.retryAfter).toBeGreaterThan(0);
  });

  it('tracks IPs independently', () => {
    const a = '198.51.100.78';
    const b = '198.51.100.79';
    for (let i = 0; i < 120; i++) checkWsMessageRate(a);
    expect(checkWsMessageRate(a).limited).toBe(true);
    expect(checkWsMessageRate(b).limited).toBe(false);
  });
});

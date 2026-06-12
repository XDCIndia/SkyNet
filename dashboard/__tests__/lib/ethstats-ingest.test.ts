/**
 * Unit tests for dashboard/lib/ethstats-ingest.ts
 *
 * These tests are pure — no I/O, no real DB.
 * The DB upsert function is covered with a mock pool.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  parseEnvelope,
  validateSecret,
  mapHello,
  mapBlock,
  mapStats,
  mapPending,
  mapLatency,
  makeNodePong,
  upsertEthstatsNode,
  type HelloPayload,
  type BlockPayload,
  type StatsPayload,
  type PendingPayload,
  type LatencyPayload,
  type NodePingPayload,
} from '@/lib/ethstats-ingest';
import type { Pool } from 'pg';

// =============================================================================
// Helpers
// =============================================================================

function makePool(queryFn: () => unknown): Pool {
  const queryMock = vi.fn().mockResolvedValue(queryFn());
  return { query: queryMock } as unknown as Pool;
}

// =============================================================================
// parseEnvelope
// =============================================================================

describe('parseEnvelope', () => {
  it('parses a standard emit envelope', () => {
    const raw = JSON.stringify({ emit: ['hello', { id: 'mynode', secret: 'abc', info: {} }] });
    const result = parseEnvelope(raw);
    expect(result).not.toBeNull();
    expect(result!.event).toBe('hello');
    expect(result!.payload.id).toBe('mynode');
  });

  it('parses an envelope without a payload (ready event)', () => {
    const raw = JSON.stringify({ emit: ['ready'] });
    const result = parseEnvelope(raw);
    expect(result).not.toBeNull();
    expect(result!.event).toBe('ready');
    expect(result!.payload).toBeUndefined();
  });

  it('returns null for a primus ping string', () => {
    const raw = JSON.stringify(`primus::ping::${Date.now()}`);
    expect(parseEnvelope(raw)).toBeNull();
  });

  it('returns null for a primus pong string', () => {
    const raw = JSON.stringify(`primus::pong::${Date.now()}`);
    expect(parseEnvelope(raw)).toBeNull();
  });

  it('returns null for malformed JSON', () => {
    expect(parseEnvelope('not-json{')).toBeNull();
  });

  it('returns null when emit is not an array', () => {
    const raw = JSON.stringify({ emit: 'hello' });
    expect(parseEnvelope(raw)).toBeNull();
  });

  it('returns null when there is no emit key', () => {
    const raw = JSON.stringify({ action: 'hello' });
    expect(parseEnvelope(raw)).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(parseEnvelope('')).toBeNull();
  });

  it('does not throw on very long garbage input', () => {
    const garbage = 'x'.repeat(10_000);
    expect(() => parseEnvelope(garbage)).not.toThrow();
  });
});

// =============================================================================
// validateSecret
// =============================================================================

describe('validateSecret', () => {
  it('accepts the correct secret (single)', () => {
    expect(validateSecret('mysecret', 'mysecret')).toBe(true);
  });

  it('accepts one of many pipe-delimited secrets', () => {
    expect(validateSecret('secretB', 'secretA|secretB|secretC')).toBe(true);
  });

  it('rejects a wrong secret', () => {
    expect(validateSecret('wrong', 'secretA|secretB')).toBe(false);
  });

  it('rejects empty secret against non-empty list', () => {
    expect(validateSecret('', 'secretA')).toBe(false);
  });

  it('rejects any secret when the allowed list is empty (fail-closed)', () => {
    expect(validateSecret('anything', '')).toBe(false);
  });

  it('is case-sensitive', () => {
    expect(validateSecret('SECRET', 'secret')).toBe(false);
  });
});

// =============================================================================
// mapHello
// =============================================================================

describe('mapHello', () => {
  const baseHello: HelloPayload = {
    id: 'xdc-mainnet-node1',
    secret: 'topsecret',
    info: {
      name: 'xdc-mainnet-node1',
      node: 'XDC/v1.4.0-rc2-xxxxxxxx/linux-amd64/go1.20.1',
      port: 30303,
      net: '50',
      protocol: 'eth/63',
      api: 'No',
      os: 'linux',
      os_v: '5.15.0',
      client: '0.1.1',
      canUpdateHistory: true,
      coinbase: 'xdcabc123',
    },
  };

  it('maps id → name', () => {
    expect(mapHello(baseHello).name).toBe('xdc-mainnet-node1');
  });

  it('maps net="50" → chainId=50, network="mainnet"', () => {
    const r = mapHello(baseHello);
    expect(r.chainId).toBe(50);
    expect(r.network).toBe('mainnet');
  });

  it('maps net="51" → chainId=51, network="apothem"', () => {
    const r = mapHello({ ...baseHello, info: { ...baseHello.info, net: '51' } });
    expect(r.chainId).toBe(51);
    expect(r.network).toBe('apothem');
  });

  it('maps unknown net → chainId only, network undefined', () => {
    const r = mapHello({ ...baseHello, info: { ...baseHello.info, net: '99' } });
    expect(r.chainId).toBe(99);
    expect(r.network).toBeUndefined();
  });

  it('parses clientType=geth from XDC version string', () => {
    expect(mapHello(baseHello).clientType).toBe('geth');
  });

  it('maps coinbase from info', () => {
    expect(mapHello(baseHello).coinbase).toBe('xdcabc123');
  });

  it('maps clientVersion from node string', () => {
    expect(mapHello(baseHello).clientVersion).toContain('XDC');
  });
});

// =============================================================================
// mapBlock — number / string coercion + XDC fields
// =============================================================================

describe('mapBlock', () => {
  it('maps numeric block number', () => {
    const payload: BlockPayload = {
      id: 'node1',
      block: { number: 12345678, hash: '0xabc', miner: '0xminer' },
    };
    const r = mapBlock(payload);
    expect(r.blockHeight).toBe(12345678);
    expect(r.blockHash).toBe('0xabc');
    expect(r.coinbase).toBe('0xminer');
  });

  it('coerces string block number', () => {
    const payload: BlockPayload = {
      id: 'node1',
      block: { number: '55000000', hash: '0xdef' },
    };
    expect(mapBlock(payload).blockHeight).toBe(55000000);
  });

  it('tolerates missing block', () => {
    const r = mapBlock({ id: 'node1' });
    expect(r.name).toBe('node1');
    expect(r.blockHeight).toBeUndefined();
  });

  it('handles latestCommittedBlockInfo present (XDC GP5)', () => {
    const payload: BlockPayload = {
      id: 'gp5node',
      block: { number: 100, hash: '0xhash' },
      latestCommittedBlockInfo: { number: 99, hash: '0xparent', round: 5 },
    };
    // We just verify mapBlock doesn't throw and still maps block fields
    const r = mapBlock(payload);
    expect(r.blockHeight).toBe(100);
  });
});

// =============================================================================
// mapStats
// =============================================================================

describe('mapStats', () => {
  it('maps stats fields', () => {
    const payload: StatsPayload = {
      id: 'node1',
      stats: { active: true, syncing: false, peers: 12, gasPrice: 1000, uptime: 99, mining: true },
    };
    const r = mapStats(payload);
    expect(r.peerCount).toBe(12);
    expect(r.isSyncing).toBe(false);
    expect(r.isActive).toBe(true);
    expect(r.mining).toBe(true);
    expect(r.uptime).toBe(99);
  });

  it('coerces string peers', () => {
    const payload: StatsPayload = {
      id: 'node1',
      stats: { peers: '8' as unknown as number },
    };
    expect(mapStats(payload).peerCount).toBe(8);
  });

  it('tolerates missing stats', () => {
    const r = mapStats({ id: 'node1' });
    expect(r.name).toBe('node1');
    expect(r.peerCount).toBeUndefined();
  });
});

// =============================================================================
// mapPending
// =============================================================================

describe('mapPending', () => {
  it('maps pending count', () => {
    const payload: PendingPayload = { id: 'node1', stats: { pending: 42 } };
    expect(mapPending(payload).pendingTx).toBe(42);
  });

  it('coerces string pending', () => {
    const payload: PendingPayload = { id: 'node1', stats: { pending: '7' as unknown as number } };
    expect(mapPending(payload).pendingTx).toBe(7);
  });

  it('handles missing stats', () => {
    expect(mapPending({ id: 'node1' }).pendingTx).toBeUndefined();
  });
});

// =============================================================================
// mapLatency
// =============================================================================

describe('mapLatency', () => {
  it('maps string latency', () => {
    const payload: LatencyPayload = { id: 'node1', latency: '120' };
    expect(mapLatency(payload).latencyMs).toBe(120);
  });

  it('maps numeric latency', () => {
    const payload: LatencyPayload = { id: 'node1', latency: 55 };
    expect(mapLatency(payload).latencyMs).toBe(55);
  });

  it('handles missing latency', () => {
    expect(mapLatency({ id: 'node1' }).latencyMs).toBeUndefined();
  });
});

// =============================================================================
// makeNodePong
// =============================================================================

describe('makeNodePong', () => {
  it('echoes clientTime back', () => {
    const payload: NodePingPayload = { id: 'node1', clientTime: '2026-06-12T10:00:00Z' };
    const pong = makeNodePong(payload);
    expect(pong.clientTime).toBe('2026-06-12T10:00:00Z');
  });

  it('sets serverTime to a current timestamp (ms)', () => {
    const before = Date.now();
    const pong = makeNodePong({ id: 'node1', clientTime: '' });
    const after = Date.now();
    expect(pong.serverTime).toBeGreaterThanOrEqual(before);
    expect(pong.serverTime).toBeLessThanOrEqual(after);
  });

  it('handles missing clientTime gracefully', () => {
    const pong = makeNodePong({ id: 'node1' });
    expect(pong.clientTime).toBe('');
    expect(typeof pong.serverTime).toBe('number');
  });

  it('returns the correct shape { clientTime, serverTime }', () => {
    const pong = makeNodePong({ id: 'n', clientTime: 'ts' });
    expect(Object.keys(pong).sort()).toEqual(['clientTime', 'serverTime']);
  });
});

// =============================================================================
// upsertEthstatsNode — mock pool
// =============================================================================

describe('upsertEthstatsNode', () => {
  it('calls pool.query at least twice (upsert + id select)', async () => {
    const rows = [{ id: 'uuid-1234' }];
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })     // upsert
      .mockResolvedValueOnce({ rows })          // id select
      .mockResolvedValueOnce({ rows: [] });     // metrics insert
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, {
      name: 'xdc-node1',
      blockHeight: 100,
      peerCount: 5,
      isSyncing: false,
      isActive: true,
      clientType: 'geth',
    });

    expect(queryMock).toHaveBeenCalledTimes(3);
  });

  it('does not insert metrics row when no metric values present', async () => {
    const rows = [{ id: 'uuid-1234' }];
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows });
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, {
      name: 'xdc-node1',
      clientType: 'geth',
    });

    // Only upsert + id select — no metrics insert
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  it('does not throw when id lookup returns no rows', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })   // upsert
      .mockResolvedValueOnce({ rows: [] });  // id select returns nothing
    const pool = { query: queryMock } as unknown as Pool;

    await expect(
      upsertEthstatsNode(pool, { name: 'ghost', blockHeight: 1, clientType: 'geth' })
    ).resolves.not.toThrow();
  });

  it('uses ON CONFLICT (name) in the upsert SQL', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] })
      .mockResolvedValueOnce({ rows: [] });
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, { name: 'n', blockHeight: 1, clientType: 'geth' });

    const firstCall = queryMock.mock.calls[0] as [string, unknown[]];
    expect(firstCall[0]).toContain('ON CONFLICT (name)');
  });
});

// =============================================================================
// Safety — malformed inputs must not throw
// =============================================================================

describe('malformed input safety', () => {
  it('mapBlock does not throw on null block fields', () => {
    expect(() =>
      mapBlock({ id: 'n', block: { number: null as unknown as number } })
    ).not.toThrow();
  });

  it('mapStats does not throw on undefined stats', () => {
    expect(() => mapStats({ id: 'n', stats: undefined })).not.toThrow();
  });

  it('parseEnvelope does not throw on an object instead of array for emit', () => {
    expect(() =>
      parseEnvelope(JSON.stringify({ emit: { event: 'hello' } }))
    ).not.toThrow();
  });

  it('parseEnvelope handles emit array with non-string first element', () => {
    const result = parseEnvelope(JSON.stringify({ emit: [42, {}] }));
    expect(result).toBeNull();
  });
});

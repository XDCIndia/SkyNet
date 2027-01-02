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
  shouldNotifyNodeUpdate,
  metricsSignature,
  shouldRecordStatsBlock,
  isLoopbackIp,
  MAX_BLOCK_AGE_SECONDS,
  MAX_BLOCK_FUTURE_SKEW_SECONDS,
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

  it('maps unknown net → chainId AND a registry-fallback network key (#826: no chain is left without a network name)', () => {
    const r = mapHello({ ...baseHello, info: { ...baseHello.info, net: '99' } });
    expect(r.chainId).toBe(99);
    expect(r.network).toBe('chain-99');
  });

  it('parses clientType=geth from XDC version string', () => {
    expect(mapHello(baseHello).clientType).toBe('geth');
  });

  it('treats the zero address as no coinbase (0x and xdc forms)', () => {
    for (const zero of ['0x' + '0'.repeat(40), 'xdc' + '0'.repeat(40)]) {
      expect(mapHello({ ...baseHello, info: { ...baseHello.info, coinbase: zero } }).coinbase).toBeUndefined();
    }
  });

  it('maps coinbase from info', () => {
    expect(mapHello(baseHello).coinbase).toBe('xdcabc123');
  });

  it('maps clientVersion from node string', () => {
    expect(mapHello(baseHello).clientVersion).toContain('XDC');
  });

  it('maps syncMode "minimal" and normalizes case', () => {
    const r = mapHello({ ...baseHello, info: { ...baseHello.info, syncMode: 'minimal' } });
    expect(r.syncMode).toBe('minimal');
    const r2 = mapHello({ ...baseHello, info: { ...baseHello.info, syncMode: 'Minimal' } });
    expect(r2.syncMode).toBe('minimal');
  });

  it('maps existing sync modes (full, snap, fast)', () => {
    for (const mode of ['full', 'snap', 'fast', 'FULL', 'Snap']) {
      const r = mapHello({ ...baseHello, info: { ...baseHello.info, syncMode: mode } });
      expect(r.syncMode).toBe(mode.toLowerCase());
    }
  });

  it('keeps unknown syncMode undefined (COALESCE retains previous value)', () => {
    const r = mapHello({ ...baseHello, info: { ...baseHello.info, syncMode: 'garbage' } });
    expect(r.syncMode).toBeUndefined();
    const r2 = mapHello({ ...baseHello, info: { ...baseHello.info, syncMode: undefined } });
    expect(r2.syncMode).toBeUndefined();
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
    // #1207: the sealer is the block's miner, never the reporting node's coinbase.
    expect(r.miner).toBe('0xminer');
    expect(r.coinbase).toBeUndefined();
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
    const r = mapBlock(payload);
    expect(r.blockHeight).toBe(100);
    expect(r.lastCommittedNumber).toBe(99);
    expect(r.lastCommittedHash).toBe('0xparent');
    expect(r.lastCommittedRound).toBe(5);
  });

  it('maps gas, difficulty, tx count and block timestamp', () => {
    const payload: BlockPayload = {
      id: 'node1',
      block: {
        number: 100,
        hash: '0xhash',
        miner: '0xminer',
        gasUsed: 21000,
        gasLimit: '30000000',
        difficulty: '123456789012345678901234567890',
        timestamp: 1750000000,
        transactions: [{ hash: '0x1' }, { hash: '0x2' }, { hash: '0x3' }],
      },
    };
    const r = mapBlock(payload);
    expect(r.gasUsed).toBe(21000);
    expect(r.gasLimit).toBe(30000000);
    // difficulty stays a string to preserve NUMERIC precision
    expect(r.difficulty).toBe('123456789012345678901234567890');
    expect(r.txCount).toBe(3);
    expect(r.blockTime).toBe(1750000000);
  });

  it('leaves new block fields undefined when absent', () => {
    const r = mapBlock({ id: 'node1', block: { number: 1 } });
    expect(r.gasUsed).toBeUndefined();
    expect(r.txCount).toBeUndefined();
    expect(r.blockTime).toBeUndefined();
    expect(r.lastCommittedNumber).toBeUndefined();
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
    expect(r.uptimePercent).toBe(99);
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

  it('uses ON CONFLICT (name, chain_id) when chainId is known (#544)', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] })
      .mockResolvedValueOnce({ rows: [] });
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, { name: 'n', chainId: 50, blockHeight: 1, clientType: 'geth' });

    const firstCall = queryMock.mock.calls[0] as [string, unknown[]];
    expect(firstCall[0]).toContain('ON CONFLICT (name, chain_id)');
  });

  it('passes syncMode through to upsert (minimal overrides previous snap) (#1251)', async () => {
    const queryMock = vi.fn().mockResolvedValue({ rows: [] });
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, { name: 'n', chainId: 50, syncMode: 'minimal', clientType: 'geth' });

    const firstCall = queryMock.mock.calls[0] as [string, unknown[]];
    // $19 is sync_mode
    expect(firstCall[1][18]).toBe('minimal');

    await upsertEthstatsNode(pool, { name: 'n', chainId: 50, syncMode: 'snap', clientType: 'geth' });
    const thirdCall = queryMock.mock.calls[2] as [string, unknown[]];
    expect(thirdCall[1][18]).toBe('snap');
  });

  it('passes null syncMode when unknown (COALESCE keeps old value) (#1251)', async () => {
    const queryMock = vi.fn().mockResolvedValue({ rows: [] });
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, { name: 'n', chainId: 50, syncMode: undefined, clientType: 'geth' });

    const firstCall = queryMock.mock.calls[0] as [string, unknown[]];
    // undefined becomes null in params; SQL uses COALESCE($19, skynet.nodes.sync_mode)
    expect(firstCall[1][18]).toBeNull();
  });

  it('falls back to the NULL-chain partial-index target when chainId is unknown (#544)', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] })
      .mockResolvedValueOnce({ rows: [] });
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, { name: 'n', blockHeight: 1, clientType: 'geth' });

    const firstCall = queryMock.mock.calls[0] as [string, unknown[]];
    expect(firstCall[0]).toContain('ON CONFLICT (name) WHERE chain_id IS NULL');
  });

  it('resolves the node id scoped to (name, chain_id) (#544)', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] })
      .mockResolvedValueOnce({ rows: [] });
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, { name: 'n', chainId: 51, blockHeight: 1, clientType: 'geth' });

    const idSelect = queryMock.mock.calls[1] as [string, unknown[]];
    expect(idSelect[0]).toContain('chain_id IS NOT DISTINCT FROM');
    expect(idSelect[1]).toEqual(['n', 51]);
  });

  it('writes new skynet.nodes columns (uptime, mining, pending, committed, ip)', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] })
      .mockResolvedValue({ rows: [] });
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, {
      name: 'n',
      clientType: 'geth',
      uptimePercent: 98,
      mining: true,
      pendingTx: 7,
      lastCommittedNumber: 99,
      lastCommittedRound: 5,
      lastCommittedHash: '0xcommitted',
      nodeIp: '203.0.113.10',
    });

    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('uptime_percent');
    expect(sql).toContain('mining');
    expect(sql).toContain('pending_tx');
    expect(sql).toContain('last_committed_number');
    expect(sql).toContain('last_committed_round');
    expect(sql).toContain('last_committed_hash');
    expect(sql).toContain('node_ip');
    // $12..$18 appended after the original 11 params
    expect(params.slice(11)).toEqual([
      98, true, 7, 99, 5, '0xcommitted', '203.0.113.10',
      null, null, null, null, null,
    ]);
  });

  it('round-trips block gas/difficulty/txCount/committed into metrics + stats_blocks SQL', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })              // nodes upsert
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] })  // id select
      .mockResolvedValueOnce({ rows: [] })              // metrics insert
      .mockResolvedValueOnce({ rows: [] });             // stats_blocks insert
    const pool = { query: queryMock } as unknown as Pool;

    // Fresh block timestamp — older blocks are rejected by the sync-flood guard.
    const blockTime = Math.floor(Date.now() / 1000);

    // Simulate what a synthetic `block` envelope produces after mapBlock,
    // merged onto a session record that got chainId from hello.
    await upsertEthstatsNode(pool, {
      name: 'xdc-node1',
      chainId: 50,
      clientType: 'geth',
      blockHeight: 55000000,
      blockHash: '0x' + 'ef'.repeat(32), // canonical — R9 format guard
      miner: '0xminer',
      gasUsed: 84000,
      gasLimit: 30000000,
      difficulty: '99999999999999999999',
      txCount: 4,
      blockTime,
      lastCommittedNumber: 54999999,
      lastCommittedRound: 12,
      lastCommittedHash: '0xcommitted',
      isActive: true,
    });

    expect(queryMock).toHaveBeenCalledTimes(4);

    // ── metrics insert carries the new block columns ──
    const [metricsSql, metricsParams] = queryMock.mock.calls[2] as [string, unknown[]];
    expect(metricsSql).toContain('skynet.node_metrics');
    expect(metricsSql).toContain('gas_used');
    expect(metricsSql).toContain('gas_limit');
    expect(metricsSql).toContain('difficulty');
    expect(metricsSql).toContain('tx_count');
    expect(metricsSql).toContain('block_time');
    // $11..$15 = gas_used, gas_limit, difficulty, tx_count, block_time
    expect(metricsParams.slice(10)).toEqual([
      84000, 30000000, '99999999999999999999', 4, blockTime,
    ]);

    // ── stats_blocks insert ──
    const [blocksSql, blocksParams] = queryMock.mock.calls[3] as [string, unknown[]];
    expect(blocksSql).toContain('skynet.stats_blocks');
    expect(blocksSql).toContain('ON CONFLICT (chain_id, hash) DO NOTHING');
    expect(blocksSql).toContain('to_timestamp');
    expect(blocksParams).toEqual([
      50,                 // chain_id
      55000000,           // number
      '0x' + 'ef'.repeat(32), // hash
      '0xminer',          // miner
      4,                  // tx_count
      84000,              // gas_used
      30000000,           // gas_limit
      '99999999999999999999', // difficulty
      blockTime,          // block_ts
    ]);

    // ── committed fields land in the nodes upsert params ──
    const nodesParams = queryMock.mock.calls[0] as [string, unknown[]];
    expect(nodesParams[1][14]).toBe(54999999); // last_committed_number ($15)
    expect(nodesParams[1][15]).toBe(12);       // last_committed_round  ($16)
    expect(nodesParams[1][16]).toBe('0xcommitted'); // last_committed_hash ($17)
  });

  it('memory-only chain (persistBlocks off) fires stats_block_live, writes NO stats_blocks row', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })              // nodes upsert
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] })  // id select
      .mockResolvedValueOnce({ rows: [] })              // metrics insert
      .mockResolvedValueOnce({ rows: [] })              // stats_block_live notify
      .mockResolvedValueOnce({ rows: [] });             // chain_tip upsert
    const pool = { query: queryMock } as unknown as Pool;
    const blockTime = Math.floor(Date.now() / 1000);

    // chain 2040 is not flagged persistBlocks in lib/chains.ts → memory-only.
    await upsertEthstatsNode(pool, {
      name: 'net2040-node1',
      chainId: 2040,
      clientType: 'geth',
      blockHeight: 123,
      blockHash: '0x' + 'ab'.repeat(32),
      miner: '0xminer',
      gasUsed: 21000,
      difficulty: '1',
      txCount: 2,
      blockTime,
      isActive: true,
    });

    const sqls = queryMock.mock.calls.map((c) => String(c[0]));
    // No per-block table writes at all.
    expect(sqls.some((s) => s.includes('skynet.stats_blocks'))).toBe(false);
    expect(sqls.some((s) => s.includes('skynet.block_propagation'))).toBe(false);
    // The block went out over the live NOTIFY instead, carrying the summary.
    const liveCall = queryMock.mock.calls.find((c) => String(c[0]).includes('stats_block_live'));
    expect(liveCall).toBeDefined();
    const payload = JSON.parse((liveCall as [string, unknown[]])[1][0] as string);
    expect(payload).toMatchObject({ c: 2040, n: 123, h: '0x' + 'ab'.repeat(32), tx: 2, gu: 21000, bt: blockTime });
    // ...and advances the one-row-per-chain tip heartbeat instead of a per-block row.
    const tipCall = queryMock.mock.calls.find((c) => String(c[0]).includes('skynet.chain_tip'));
    expect(tipCall).toBeDefined();
    expect(String((tipCall as [string, unknown[]])[0])).toContain('EXCLUDED.number > skynet.chain_tip.number');
    expect((tipCall as [string, unknown[]])[1]).toEqual([2040, 123, '0x' + 'ab'.repeat(32), blockTime]);
  });

  it('replayed block still uses ON CONFLICT DO NOTHING for stats_blocks', async () => {
    const queryMock = vi.fn().mockImplementation((sql: string) =>
      Promise.resolve(
        String(sql).includes('SELECT id FROM skynet.nodes')
          ? { rows: [{ id: 'u1' }] }
          : { rows: [] }
      )
    );
    const pool = { query: queryMock } as unknown as Pool;

    const rec = {
      name: 'xdc-node1',
      chainId: 50,
      clientType: 'geth',
      blockHeight: 100,
      blockHash: '0x' + '12'.repeat(32), // canonical — R9 format guard
      // fresh timestamp — the sync-flood guard rejects old blocks outright
      blockTime: Math.floor(Date.now() / 1000),
    };

    await upsertEthstatsNode(pool, rec);
    await upsertEthstatsNode(pool, rec); // replay

    const statsBlocksCalls = queryMock.mock.calls.filter((c) =>
      String(c[0]).includes('skynet.stats_blocks')
    ) as [string, unknown[]][];
    expect(statsBlocksCalls).toHaveLength(2);
    for (const [sql] of statsBlocksCalls) {
      // never UPDATE — first_seen_at must survive replays
      expect(sql).toContain('ON CONFLICT (chain_id, hash) DO NOTHING');
      expect(sql).not.toContain('DO UPDATE');
    }
  });

  it('skips stats_blocks insert when chainId or block hash is unknown', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] })
      .mockResolvedValue({ rows: [] });
    const pool = { query: queryMock } as unknown as Pool;

    // block hash but no chainId
    await upsertEthstatsNode(pool, {
      name: 'n',
      clientType: 'geth',
      blockHeight: 1,
      blockHash: '0xabc',
    });
    // chainId but no block hash
    await upsertEthstatsNode(pool, {
      name: 'n',
      chainId: 50,
      clientType: 'geth',
      blockHeight: 1,
    });

    const statsBlocksCalls = queryMock.mock.calls.filter((c) =>
      String(c[0]).includes('skynet.stats_blocks')
    );
    expect(statsBlocksCalls).toHaveLength(0);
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

// =============================================================================
// T16 gap-fill — validateSecret edge cases
// (Constant-time behaviour is structural: safeEqual has no early return, so
// both the equal-length and length-mismatch branches are exercised here
// rather than by flaky wall-clock timing assertions.)
// =============================================================================

describe('validateSecret — gap-fill edge cases', () => {
  it('tolerates empty segments from trailing/duplicate pipes', () => {
    expect(validateSecret('secretA', 'secretA|')).toBe(true);
    expect(validateSecret('secretB', 'secretA||secretB')).toBe(true);
  });

  it('rejects a prefix of a valid secret (no partial match)', () => {
    expect(validateSecret('secr', 'secret')).toBe(false);
  });

  it('rejects a longer secret sharing the same prefix (length-mismatch branch)', () => {
    expect(validateSecret('secretX', 'secret')).toBe(false);
  });

  it('does not trim whitespace on either side', () => {
    expect(validateSecret('secret ', 'secret')).toBe(false);
    expect(validateSecret(' secret', ' secret')).toBe(true);
  });
});

// =============================================================================
// T16 gap-fill — parseEnvelope edge cases
// =============================================================================

describe('parseEnvelope — gap-fill edge cases', () => {
  it('ignores extra elements after the payload', () => {
    const raw = JSON.stringify({ emit: ['block', { id: 'n' }, { junk: true }] });
    const r = parseEnvelope(raw);
    expect(r).not.toBeNull();
    expect(r!.event).toBe('block');
    expect(r!.payload).toEqual({ id: 'n' });
  });

  it('returns null for an empty emit array', () => {
    expect(parseEnvelope(JSON.stringify({ emit: [] }))).toBeNull();
  });

  it('returns null for a top-level JSON array', () => {
    expect(parseEnvelope('[1,2,3]')).toBeNull();
  });

  it('returns null for a bare JSON string that is not a primus frame', () => {
    expect(parseEnvelope('"hello"')).toBeNull();
  });
});

// =============================================================================
// T16 gap-fill — mapHello edge cases
// =============================================================================

describe('mapHello — gap-fill edge cases', () => {
  it('tolerates a missing info object', () => {
    const r = mapHello({ id: 'bare-node', secret: 's' } as HelloPayload);
    expect(r.name).toBe('bare-node');
    expect(r.chainId).toBeUndefined();
    expect(r.network).toBeUndefined();
    expect(r.clientType).toBe('geth'); // default
    expect(r.clientVersion).toBeUndefined();
    expect(r.coinbase).toBeUndefined();
  });

  it('trims whitespace around net', () => {
    const r = mapHello({ id: 'n', secret: 's', info: { net: ' 51 ' } });
    expect(r.chainId).toBe(51);
    expect(r.network).toBe('apothem');
  });

  it('non-numeric net yields no chainId or network', () => {
    const r = mapHello({ id: 'n', secret: 's', info: { net: 'abc' } });
    expect(r.chainId).toBeUndefined();
    expect(r.network).toBeUndefined();
  });

  it.each([
    ['Nethermind/v1.25.4', 'nethermind'],
    ['erigon/2.60.0/linux-amd64', 'erigon'],
    ['reth/v1.0.0', 'reth'],
    ['XDC/v1.5.0/linux-amd64/go1.22', 'geth'],
  ])('parses clientType=%s from node version string', (node, expected) => {
    expect(mapHello({ id: 'n', secret: 's', info: { node } }).clientType).toBe(expected);
  });

  it('falls back to info.client for clientVersion when node is absent', () => {
    const r = mapHello({ id: 'n', secret: 's', info: { client: '0.1.1' } });
    expect(r.clientVersion).toBe('0.1.1');
    expect(r.clientType).toBe('geth');
  });
});

// =============================================================================
// T16 gap-fill — mapBlock edge cases
// =============================================================================

describe('mapBlock — gap-fill edge cases', () => {
  it('stringifies a numeric difficulty (precision guard)', () => {
    const big = 2 ** 60;
    const r = mapBlock({ id: 'n', block: { number: 1, difficulty: big } });
    expect(r.difficulty).toBe(String(big));
  });

  it('ignores a non-array transactions field', () => {
    const r = mapBlock({
      id: 'n',
      block: { number: 1, transactions: 7 as unknown as Array<{ hash: string }> },
    });
    expect(r.txCount).toBeUndefined();
  });

  it('treats an empty-string hash as absent', () => {
    expect(mapBlock({ id: 'n', block: { number: 1, hash: '' } }).blockHash).toBeUndefined();
  });

  it('coerces a string timestamp', () => {
    expect(mapBlock({ id: 'n', block: { number: 1, timestamp: '1750000000' } }).blockTime)
      .toBe(1750000000);
  });

  it('floors a float block number and drops garbage numbers', () => {
    expect(mapBlock({ id: 'n', block: { number: 100.9 } }).blockHeight).toBe(100);
    expect(mapBlock({ id: 'n', block: { number: 'abc' } }).blockHeight).toBeUndefined();
  });

  it('handles partial latestCommittedBlockInfo (number only)', () => {
    const r = mapBlock({ id: 'n', block: { number: 5 }, latestCommittedBlockInfo: { number: 4 } });
    expect(r.lastCommittedNumber).toBe(4);
    expect(r.lastCommittedRound).toBeUndefined();
    expect(r.lastCommittedHash).toBeUndefined();
  });

  it('coerces string fields in latestCommittedBlockInfo', () => {
    const r = mapBlock({
      id: 'n',
      block: { number: 5 },
      latestCommittedBlockInfo: { number: '4', round: '2', hash: '0xh' },
    });
    expect(r.lastCommittedNumber).toBe(4);
    expect(r.lastCommittedRound).toBe(2);
    expect(r.lastCommittedHash).toBe('0xh');
  });
});

// =============================================================================
// T16 gap-fill — mapStats edge cases
// =============================================================================

describe('mapStats — gap-fill edge cases', () => {
  it('maps gasPrice (string-coerced)', () => {
    const r = mapStats({ id: 'n', stats: { gasPrice: '25000000000' } });
    expect(r.gasPrice).toBe(25000000000);
  });

  it('coerces string uptime', () => {
    const r = mapStats({ id: 'n', stats: { uptime: '97' as unknown as number } });
    expect(r.uptimePercent).toBe(97);
  });

  it('ignores non-boolean syncing/active/mining values', () => {
    const stats = { syncing: 1, active: 'yes', mining: 0 } as unknown as StatsPayload['stats'];
    const r = mapStats({ id: 'n', stats });
    expect(r.isSyncing).toBeUndefined();
    expect(r.isActive).toBeUndefined();
    expect(r.mining).toBeUndefined();
  });
});

// =============================================================================
// T16 gap-fill — mapPending / mapLatency edge cases
// =============================================================================

describe('mapPending — gap-fill edge cases', () => {
  it('stats present without pending → undefined', () => {
    expect(mapPending({ id: 'n', stats: {} }).pendingTx).toBeUndefined();
  });

  it('truncates float pending strings via parseInt', () => {
    const payload: PendingPayload = { id: 'n', stats: { pending: '7.9' as unknown as number } };
    expect(mapPending(payload).pendingTx).toBe(7);
  });
});

describe('mapLatency — gap-fill edge cases', () => {
  it('non-numeric latency string → undefined, never NaN', () => {
    const r = mapLatency({ id: 'n', latency: 'fast' });
    expect(r.latencyMs).toBeUndefined();
  });

  it('floors float latency', () => {
    expect(mapLatency({ id: 'n', latency: 55.9 }).latencyMs).toBe(55);
  });
});

// =============================================================================
// T16 gap-fill — upsertEthstatsNode metrics param positions
// =============================================================================

describe('upsertEthstatsNode — gap-fill', () => {
  it('latency-only record still inserts a metrics row (rpc_latency_ms $8)', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })              // upsert
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] })  // id select
      .mockResolvedValueOnce({ rows: [] });             // metrics insert
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, { name: 'n', clientType: 'geth', latencyMs: 123 });

    // latencyMs counts as a metric → 3 calls; no chainId/blockHash → no stats_blocks
    expect(queryMock).toHaveBeenCalledTimes(3);
    const [sql, params] = queryMock.mock.calls[2] as [string, unknown[]];
    expect(sql).toContain('rpc_latency_ms');
    expect(params[7]).toBe(123);   // $8 rpc_latency_ms
    expect(params[9]).toBeNull();  // $10 gas_price absent
  });

  it('metrics insert carries gas_price at $10 when provided', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] })
      .mockResolvedValue({ rows: [] });
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, { name: 'n', clientType: 'geth', peerCount: 3, gasPrice: 250 });

    const [, params] = queryMock.mock.calls[2] as [string, unknown[]];
    expect(params[9]).toBe(250); // $10 gas_price
  });
});

// =============================================================================
// metrics dedupe — skipMetrics option + signature (#517)
// =============================================================================

describe('upsertEthstatsNode — skipMetrics', () => {
  it('upserts the node but writes no metrics row when skipMetrics is set', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })              // upsert
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] }); // id select
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(
      pool,
      { name: 'n', clientType: 'geth', peerCount: 3 },
      1_800_000_000_000,
      { skipMetrics: true }
    );

    // 2 calls (upsert + id select); the metrics INSERT must not happen
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(
      queryMock.mock.calls.every(([sql]) => !(sql as string).includes('node_metrics'))
    ).toBe(true);
  });

  it('still writes the metrics row when skipMetrics is false/absent', async () => {
    const queryMock = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'u1' }] })
      .mockResolvedValueOnce({ rows: [] });
    const pool = { query: queryMock } as unknown as Pool;

    await upsertEthstatsNode(pool, { name: 'n', clientType: 'geth', peerCount: 3 });

    expect(queryMock).toHaveBeenCalledTimes(3);
    expect(queryMock.mock.calls[2]![0]).toContain('node_metrics');
  });
});

describe('metricsSignature', () => {
  it('changes with sync state and client, not with per-block values', () => {
    const a = { name: 'n', blockHeight: 100, peerCount: 3, isSyncing: false, clientVersion: 'v1' };
    expect(metricsSignature(a)).toBe(metricsSignature({ ...a }));
    // per-block and per-tick values are sampled, not written on every change
    expect(metricsSignature(a)).toBe(metricsSignature({ ...a, blockHeight: 101 }));
    expect(metricsSignature(a)).toBe(metricsSignature({ ...a, peerCount: 4 }));
    expect(metricsSignature(a)).toBe(metricsSignature({ ...a, latencyMs: 250 }));
    // state changes are written at once
    expect(metricsSignature(a)).not.toBe(metricsSignature({ ...a, isSyncing: true }));
    expect(metricsSignature(a)).not.toBe(metricsSignature({ ...a, clientVersion: 'v2' }));
  });
});

// =============================================================================
// stats_blocks write guard — sync-flood / garbage / loopback protection
// =============================================================================

describe('isLoopbackIp', () => {
  it('flags IPv4 and IPv6 loopback', () => {
    expect(isLoopbackIp('127.0.0.1')).toBe(true);
    expect(isLoopbackIp('::1')).toBe(true);
    expect(isLoopbackIp('localhost')).toBe(true);
  });

  it('flags IPv4-mapped loopback', () => {
    expect(isLoopbackIp('::ffff:127.0.0.1')).toBe(true);
  });

  it('does not flag real or absent IPs', () => {
    expect(isLoopbackIp('44.1.2.3')).toBe(false);
    expect(isLoopbackIp(undefined)).toBe(false);
    expect(isLoopbackIp('')).toBe(false);
  });
});

describe('shouldRecordStatsBlock', () => {
  const NOW_MS = 1_800_000_000_000; // fixed clock for determinism
  const nowSec = NOW_MS / 1000;
  // R9: blockHash must now be a canonical 0x-prefixed 32-byte hash.
  const VALID_HASH = '0x' + 'ab'.repeat(32);
  const base = {
    name: 'n',
    chainId: 50,
    blockHeight: 105_000_000,
    blockHash: VALID_HASH,
    blockTime: nowSec - 5, // 5 s old — fresh
  };

  it('accepts a fresh block', () => {
    expect(shouldRecordStatsBlock(base, NOW_MS)).toBe(true);
  });

  it('rejects a future-dated block beyond the skew tolerance (R9)', () => {
    expect(
      shouldRecordStatsBlock({ ...base, blockTime: nowSec + 3600 }, NOW_MS)
    ).toBe(false);
  });

  it('accepts a block within the future-skew tolerance (NTP drift)', () => {
    expect(
      shouldRecordStatsBlock({ ...base, blockTime: nowSec + MAX_BLOCK_FUTURE_SKEW_SECONDS }, NOW_MS)
    ).toBe(true);
    expect(
      shouldRecordStatsBlock({ ...base, blockTime: nowSec + MAX_BLOCK_FUTURE_SKEW_SECONDS + 1 }, NOW_MS)
    ).toBe(false);
  });

  it('rejects non-canonical block hashes (R9 forgery key)', () => {
    for (const bad of ['0xabc', '0xdeadbeef', 'abcdef', '0x' + 'ab'.repeat(31), '0x' + 'zz'.repeat(32)]) {
      expect(shouldRecordStatsBlock({ ...base, blockHash: bad }, NOW_MS), bad).toBe(false);
    }
  });

  it('accepts a block exactly MAX_BLOCK_AGE_SECONDS old (boundary)', () => {
    expect(
      shouldRecordStatsBlock({ ...base, blockTime: nowSec - MAX_BLOCK_AGE_SECONDS }, NOW_MS)
    ).toBe(true);
  });

  it('rejects a block older than 10 minutes (sync-flood replay)', () => {
    expect(
      shouldRecordStatsBlock({ ...base, blockTime: nowSec - MAX_BLOCK_AGE_SECONDS - 1 }, NOW_MS)
    ).toBe(false);
  });

  it('rejects years-old blocks from catching-up nodes', () => {
    expect(shouldRecordStatsBlock({ ...base, blockTime: 1_700_000_000 }, NOW_MS)).toBe(false);
  });

  it('rejects null/0/undefined blockTime (1970 genesis garbage)', () => {
    expect(shouldRecordStatsBlock({ ...base, blockTime: 0 }, NOW_MS)).toBe(false);
    expect(
      shouldRecordStatsBlock({ ...base, blockTime: null as unknown as number }, NOW_MS)
    ).toBe(false);
    const { blockTime: _omit, ...noTime } = base;
    expect(shouldRecordStatsBlock(noTime, NOW_MS)).toBe(false);
  });

  it('rejects 0/undefined blockHeight (genesis/unsynced report)', () => {
    expect(shouldRecordStatsBlock({ ...base, blockHeight: 0 }, NOW_MS)).toBe(false);
    const { blockHeight: _omit, ...noHeight } = base;
    expect(shouldRecordStatsBlock(noHeight, NOW_MS)).toBe(false);
  });

  it('rejects loopback test nodes (IPv4, IPv6, IPv4-mapped)', () => {
    expect(shouldRecordStatsBlock({ ...base, nodeIp: '127.0.0.1' }, NOW_MS)).toBe(false);
    expect(shouldRecordStatsBlock({ ...base, nodeIp: '::1' }, NOW_MS)).toBe(false);
    expect(shouldRecordStatsBlock({ ...base, nodeIp: '::ffff:127.0.0.1' }, NOW_MS)).toBe(false);
  });

  it('rejects when chainId or block hash is unknown', () => {
    const { chainId: _c, ...noChain } = base;
    expect(shouldRecordStatsBlock(noChain, NOW_MS)).toBe(false);
    expect(shouldRecordStatsBlock({ ...base, blockHash: undefined }, NOW_MS)).toBe(false);
    expect(shouldRecordStatsBlock({ ...base, blockHash: '' }, NOW_MS)).toBe(false);
  });

  // Chain discovery is dynamic by default now: the credential is the gate, not
  // a curated list. The old #549 default rejected real operator nodes (net
  // 123414) at hello, and the refusal was invisible outside a server log.
  it('admits an unlisted chain by default so new networks self-register', () => {
    expect(shouldRecordStatsBlock({ ...base, chainId: 999999 }, NOW_MS)).toBe(true);
    expect(shouldRecordStatsBlock({ ...base, chainId: 123414 }, NOW_MS)).toBe(true);
  });

  it('still admits the previously hardcoded chains', () => {
    for (const chainId of [50, 51, 5151, 12345, 20118, 20250, 34093]) {
      expect(shouldRecordStatsBlock({ ...base, chainId }, NOW_MS), String(chainId)).toBe(true);
    }
  });

  it('rejects structurally impossible chain ids — range check, not allowlist', () => {
    for (const chainId of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      expect(shouldRecordStatsBlock({ ...base, chainId }, NOW_MS), String(chainId)).toBe(false);
    }
  });

  it('honours ETHSTATS_ALLOWED_CHAINS as an opt-in restriction', () => {
    process.env.ETHSTATS_ALLOWED_CHAINS = '50,51';
    expect(shouldRecordStatsBlock({ ...base, chainId: 34093 }, NOW_MS)).toBe(false);
    expect(shouldRecordStatsBlock({ ...base, chainId: 51 }, NOW_MS)).toBe(true);
    process.env.ETHSTATS_ALLOWED_CHAINS = '*';
    expect(shouldRecordStatsBlock({ ...base, chainId: 999999 }, NOW_MS)).toBe(true);
    delete process.env.ETHSTATS_ALLOWED_CHAINS;
  });

  it('treats a blank or malformed restriction as unset rather than admit-nothing', () => {
    // A blank env var in a deploy config must not black-hole the whole fleet,
    // and neither must a typo like ETHSTATS_ALLOWED_CHAINS=abc.
    for (const raw of ['', '   ', 'abc', ',,']) {
      process.env.ETHSTATS_ALLOWED_CHAINS = raw;
      expect(shouldRecordStatsBlock({ ...base, chainId: 34093 }, NOW_MS), JSON.stringify(raw)).toBe(true);
    }
    delete process.env.ETHSTATS_ALLOWED_CHAINS;
  });

  it('defaults to the wall clock when nowMs is omitted', () => {
    expect(
      shouldRecordStatsBlock({ ...base, blockTime: Math.floor(Date.now() / 1000) - 5 })
    ).toBe(true);
  });
});

describe('upsertEthstatsNode — stats_blocks guard', () => {
  const NOW_MS = 1_800_000_000_000;
  const nowSec = NOW_MS / 1000;

  function makeGuardPool() {
    const queryMock = vi.fn().mockImplementation((sql: string) => {
      const s = String(sql);
      if (s.includes('SELECT id FROM skynet.nodes')) {
        return Promise.resolve({ rows: [{ id: 'u1' }] });
      }
      if (s.includes('skynet.stats_blocks')) {
        // simulate a genuinely-new insert (rowCount 1) so pg_notify fires
        return Promise.resolve({ rows: [{ chain_id: 50 }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [] });
    });
    return { pool: { query: queryMock } as unknown as Pool, queryMock };
  }

  function sqlCallsMatching(queryMock: ReturnType<typeof vi.fn>, needle: string) {
    return queryMock.mock.calls.filter((c) => String(c[0]).includes(needle));
  }

  it('skips stats_blocks + pg_notify for blocks older than 10 minutes but still upserts node + metrics', async () => {
    const { pool, queryMock } = makeGuardPool();

    await upsertEthstatsNode(pool, {
      name: 'geth-mainnet-167.235.13.113',
      chainId: 50,
      clientType: 'geth',
      blockHeight: 44_100_000,        // node catching up, real tip is ~105M
      blockHash: '0xhistorical',
      blockTime: nowSec - 3600,       // 1 h old → sync-flood replay
      isActive: true,
    }, NOW_MS);

    // node upsert + id select + metrics insert still happened
    expect(sqlCallsMatching(queryMock, 'INSERT INTO skynet.nodes')).toHaveLength(1);
    expect(sqlCallsMatching(queryMock, 'INSERT INTO skynet.node_metrics')).toHaveLength(1);
    // ...but nothing reached stats_blocks and no realtime broadcast fired
    expect(sqlCallsMatching(queryMock, 'skynet.stats_blocks')).toHaveLength(0);
    expect(sqlCallsMatching(queryMock, 'pg_notify')).toHaveLength(0);
  });

  it('skips stats_blocks when blockTime is 0 (1970 garbage)', async () => {
    const { pool, queryMock } = makeGuardPool();

    await upsertEthstatsNode(pool, {
      name: 'n',
      chainId: 50,
      clientType: 'geth',
      blockHeight: 100,
      blockHash: '0xabc',
      blockTime: 0,
    }, NOW_MS);

    expect(sqlCallsMatching(queryMock, 'skynet.stats_blocks')).toHaveLength(0);
  });

  it('skips stats_blocks when blockTime is undefined', async () => {
    const { pool, queryMock } = makeGuardPool();

    await upsertEthstatsNode(pool, {
      name: 'n',
      chainId: 50,
      clientType: 'geth',
      blockHeight: 100,
      blockHash: '0xabc',
    }, NOW_MS);

    expect(sqlCallsMatching(queryMock, 'skynet.stats_blocks')).toHaveLength(0);
  });

  it('skips stats_blocks when blockHeight is 0 (genesis report)', async () => {
    const { pool, queryMock } = makeGuardPool();

    await upsertEthstatsNode(pool, {
      name: 'n',
      chainId: 50,
      clientType: 'geth',
      blockHeight: 0,
      blockHash: '0xgenesishash',
      blockTime: nowSec - 5,
    }, NOW_MS);

    expect(sqlCallsMatching(queryMock, 'skynet.stats_blocks')).toHaveLength(0);
  });

  it('skips stats_blocks for loopback smoke-test nodes', async () => {
    const { pool, queryMock } = makeGuardPool();

    await upsertEthstatsNode(pool, {
      name: 'smoke-test-node',
      chainId: 50,
      clientType: 'geth',
      blockHeight: 81234567,
      blockHash: '0xdeadbeef',
      blockTime: nowSec - 5,
      nodeIp: '127.0.0.1',
    }, NOW_MS);

    expect(sqlCallsMatching(queryMock, 'skynet.stats_blocks')).toHaveLength(0);
    expect(sqlCallsMatching(queryMock, 'pg_notify')).toHaveLength(0);
  });

  it('still upserts the node row for a syncing node reporting an old block', async () => {
    const { pool, queryMock } = makeGuardPool();

    await upsertEthstatsNode(pool, {
      name: 'syncing-node',
      chainId: 50,
      clientType: 'geth',
      blockHeight: 44_100_000,
      blockHash: '0xoldblock',
      blockTime: nowSec - 86_400, // a day old — mid-sync replay
      isSyncing: true,
      isActive: true,
      peerCount: 3,
    }, NOW_MS);

    // node presence/height/sync state must still be persisted
    const nodeUpserts = sqlCallsMatching(queryMock, 'INSERT INTO skynet.nodes');
    expect(nodeUpserts).toHaveLength(1);
    const params = nodeUpserts[0]![1] as unknown[];
    expect(params[6]).toBe(44_100_000); // block_height
    expect(params[9]).toBe(true);        // is_syncing
    // but the historical block never touches stats_blocks
    expect(sqlCallsMatching(queryMock, 'skynet.stats_blocks')).toHaveLength(0);
  });

  it('inserts stats_blocks + fires pg_notify for a fresh live block', async () => {
    const { pool, queryMock } = makeGuardPool();

    await upsertEthstatsNode(pool, {
      name: 'healthy-node',
      chainId: 50,
      clientType: 'geth',
      blockHeight: 105_000_001,
      blockHash: '0x' + 'cd'.repeat(32), // canonical hash — R9 format guard
      blockTime: nowSec - 2,
      nodeIp: '44.1.2.3',
    }, NOW_MS);

    expect(sqlCallsMatching(queryMock, 'skynet.stats_blocks')).toHaveLength(1);
    // mock reports rowCount 1 (genuinely new block) → realtime broadcast fires
    expect(sqlCallsMatching(queryMock, 'pg_notify')).toHaveLength(1);
  });
});

// =============================================================================
// stats_node_update notify — RT-SERVER-1
// =============================================================================

describe('shouldNotifyNodeUpdate (RT-SERVER-1 throttle)', () => {
  it('allows the first notify for a node and throttles repeats inside 5s', () => {
    expect(shouldNotifyNodeUpdate('rt-throttle-a', 1_000_000)).toBe(true);
    expect(shouldNotifyNodeUpdate('rt-throttle-a', 1_000_001)).toBe(false);
    expect(shouldNotifyNodeUpdate('rt-throttle-a', 1_004_999)).toBe(false);
  });

  it('allows a new notify once the 5s window has passed', () => {
    expect(shouldNotifyNodeUpdate('rt-throttle-b', 2_000_000)).toBe(true);
    expect(shouldNotifyNodeUpdate('rt-throttle-b', 2_005_000)).toBe(true);
  });

  it('throttles per node — other nodes are unaffected', () => {
    expect(shouldNotifyNodeUpdate('rt-throttle-c1', 3_000_000)).toBe(true);
    expect(shouldNotifyNodeUpdate('rt-throttle-c2', 3_000_000)).toBe(true);
    expect(shouldNotifyNodeUpdate('rt-throttle-c1', 3_000_001)).toBe(false);
    expect(shouldNotifyNodeUpdate('rt-throttle-c2', 3_000_001)).toBe(false);
  });

  it('stays bounded under forged-name churn (hostile node names)', () => {
    // A rogue fleet node can hello with unlimited distinct names; the map is
    // hard-capped so this must neither throw nor grow without limit.
    expect(shouldNotifyNodeUpdate('rt-cap-anchor', 4_000_000)).toBe(true);
    for (let i = 0; i < 6000; i++) {
      expect(shouldNotifyNodeUpdate(`rt-cap-${i}`, 4_000_000)).toBe(true);
    }
    // The hard cap pruned/cleared the map — the anchor may notify again
    // instead of the map holding 6001 entries forever.
    expect(shouldNotifyNodeUpdate('rt-cap-anchor', 4_000_001)).toBe(true);
  });
});

describe('upsertEthstatsNode — stats_node_update notify (RT-SERVER-1)', () => {
  const NOW_MS = 1_800_000_000_000;

  function makeNotifyPool() {
    const queryMock = vi.fn().mockImplementation((sql: string) => {
      const s = String(sql);
      if (s.includes('SELECT id FROM skynet.nodes')) {
        return Promise.resolve({ rows: [{ id: 'u1' }] });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    return { pool: { query: queryMock } as unknown as Pool, queryMock };
  }

  const notifyCalls = (queryMock: ReturnType<typeof vi.fn>) =>
    queryMock.mock.calls.filter((c) => String(c[0]).includes('stats_node_update'));

  it('fires pg_notify(stats_node_update, name) for node-level events', async () => {
    const { pool, queryMock } = makeNotifyPool();

    await upsertEthstatsNode(
      pool,
      { name: 'rt-notify-1', chainId: 50, clientType: 'geth', peerCount: 7 },
      NOW_MS,
      { nodeUpdate: true }
    );

    const calls = notifyCalls(queryMock);
    expect(calls).toHaveLength(1);
    expect(String(calls[0]![0])).toContain('pg_notify');
    expect((calls[0]![1] as unknown[])[0]).toBe('rt-notify-1');
  });

  it('does NOT fire when nodeUpdate is not set (block/history/plain path)', async () => {
    const { pool, queryMock } = makeNotifyPool();

    await upsertEthstatsNode(
      pool,
      { name: 'rt-notify-2', chainId: 50, clientType: 'geth', peerCount: 7 },
      NOW_MS
    );

    expect(notifyCalls(queryMock)).toHaveLength(0);
  });

  it('throttles to 1 notify per node per 5s, re-arming after the window', async () => {
    const { pool, queryMock } = makeNotifyPool();
    const rec = { name: 'rt-notify-3', chainId: 50, clientType: 'geth', peerCount: 7 };

    await upsertEthstatsNode(pool, rec, NOW_MS, { nodeUpdate: true });
    await upsertEthstatsNode(pool, rec, NOW_MS + 1000, { nodeUpdate: true });
    await upsertEthstatsNode(pool, rec, NOW_MS + 4999, { nodeUpdate: true });
    expect(notifyCalls(queryMock)).toHaveLength(1);

    await upsertEthstatsNode(pool, rec, NOW_MS + 5000, { nodeUpdate: true });
    expect(notifyCalls(queryMock)).toHaveLength(2);
  });

  it('still fires when the metrics row is skipped (skipMetrics dedupe path)', async () => {
    const { pool, queryMock } = makeNotifyPool();

    await upsertEthstatsNode(
      pool,
      { name: 'rt-notify-4', chainId: 50, clientType: 'geth' },
      NOW_MS,
      { skipMetrics: true, nodeUpdate: true }
    );

    expect(notifyCalls(queryMock)).toHaveLength(1);
  });

  it('caps the payload — node names are hostile input (pg_notify 8000-byte limit)', async () => {
    const { pool, queryMock } = makeNotifyPool();
    const longName = `rt-notify-5-${'x'.repeat(500)}`;

    await upsertEthstatsNode(
      pool,
      { name: longName, chainId: 50, clientType: 'geth' },
      NOW_MS,
      { nodeUpdate: true }
    );

    const calls = notifyCalls(queryMock);
    expect(calls).toHaveLength(1);
    expect(((calls[0]![1] as unknown[])[0] as string).length).toBe(200);
  });
});

// #1363: block size and node (datadir) size
describe('block size and node size (#1363)', () => {
  it('maps block.size and stats.nodeSizeBytes; 0 / absent stay unreported', () => {
    expect(mapBlock({ id: 'n', block: { number: 1, size: '0x400' } }).blockSizeBytes).toBe(1024);
    expect(mapBlock({ id: 'n', block: { number: 1, size: 0 } }).blockSizeBytes).toBeUndefined();
    expect(mapBlock({ id: 'n', block: { number: 1 } }).blockSizeBytes).toBeUndefined();
    expect(mapStats({ id: 'n', stats: { nodeSizeBytes: 5e9 } }).nodeSizeBytes).toBe(5e9);
    expect(mapStats({ id: 'n', stats: { nodeSizeBytes: 0 } }).nodeSizeBytes).toBeUndefined();
  });

  it('writes them as $22/$23 with COALESCE so a missing report keeps the last value', async () => {
    const queryMock = vi.fn().mockResolvedValue({ rows: [] });
    const pool = { query: queryMock } as unknown as Pool;
    await upsertEthstatsNode(pool, { name: 'n', chainId: 14310, blockSizeBytes: 2048, nodeSizeBytes: 7, clientType: 'geth' });
    await upsertEthstatsNode(pool, { name: 'n', chainId: 14310, clientType: 'geth' });
    const [sql, p1] = queryMock.mock.calls[0] as [string, unknown[]];
    expect(p1[21]).toBe(2048);
    expect(p1[22]).toBe(7);
    expect(sql).toContain('block_size_bytes      = COALESCE($22, skynet.nodes.block_size_bytes)');
    expect(sql).toContain('datadir_bytes         = COALESCE($23, skynet.nodes.datadir_bytes)');
    const p2 = (queryMock.mock.calls[2] as [string, unknown[]])[1];
    expect(p2[21]).toBeNull();
    expect(p2[22]).toBeNull();
  });
});

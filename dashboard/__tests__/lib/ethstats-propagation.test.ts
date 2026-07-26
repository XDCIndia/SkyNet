/**
 * Unit tests for issue #750 — per-node block propagation latency in
 * dashboard/lib/ethstats-ingest.ts.
 *
 * Pure helper tests need no I/O; the upsert path uses a mock pool.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  computePropagationMs,
  upsertEthstatsNode,
  MAX_PROPAGATION_MS,
  MAX_BLOCK_AGE_SECONDS,
  type EthstatsNodeRecord,
} from '@/lib/ethstats-ingest';
import type { Pool } from 'pg';

const NOW_MS = 1_800_000_000_000; // fixed clock for determinism
const NOW_SEC = NOW_MS / 1000;
const VALID_HASH = '0x' + 'ab'.repeat(32);

function liveBlockRecord(): Partial<EthstatsNodeRecord> & { name: string } {
  return {
    name: 'node-1',
    chainId: 50,
    network: 'mainnet',
    blockHeight: 9_000_000,
    blockHash: VALID_HASH,
    blockTime: NOW_SEC - 1, // sealed 1s ago
    isActive: true,
    nodeIp: '203.0.113.10',
  };
}

/**
 * Mock pool routing by SQL text: the node-id lookup returns a fixed id,
 * everything else succeeds with no rows.
 */
function makePool() {
  const query = vi.fn().mockImplementation((sql: string) => {
    if (sql.includes('SELECT id FROM skynet.nodes')) {
      return Promise.resolve({ rows: [{ id: 'node-uuid-1' }], rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  return { pool: { query } as unknown as Pool, query };
}

// =============================================================================
// computePropagationMs
// =============================================================================

describe('computePropagationMs (#750)', () => {
  it('returns the seal→import delay in ms', () => {
    expect(computePropagationMs(NOW_SEC - 2, NOW_MS)).toBe(2000);
  });

  it('clamps small negative values (NTP drift) to 0', () => {
    expect(computePropagationMs(NOW_SEC + 5, NOW_MS)).toBe(0);
  });

  it('returns null when the block timestamp is missing', () => {
    expect(computePropagationMs(undefined, NOW_MS)).toBeNull();
    expect(computePropagationMs(0, NOW_MS)).toBeNull();
  });

  it('returns null for sync-flood replays older than the stats-block guard window', () => {
    expect(computePropagationMs(NOW_SEC - MAX_BLOCK_AGE_SECONDS - 1, NOW_MS)).toBeNull();
    expect(MAX_PROPAGATION_MS).toBe(MAX_BLOCK_AGE_SECONDS * 1000);
  });
});

// =============================================================================
// upsertEthstatsNode — recordPropagation
// =============================================================================

describe('upsertEthstatsNode recordPropagation (#750)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('inserts one block_propagation row for a live block event', async () => {
    const { pool, query } = makePool();
    await upsertEthstatsNode(pool, liveBlockRecord(), NOW_MS, { recordPropagation: true });

    const insert = query.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.block_propagation')
    );
    expect(insert).toBeDefined();
    const params = insert![1] as unknown[];
    expect(params[0]).toBe('node-uuid-1'); // node_id
    expect(params[1]).toBe(50); // chain_id
    expect(params[2]).toBe(9_000_000); // block_number
    expect(params[3]).toBe(VALID_HASH); // block_hash
    expect(params[4]).toBe(NOW_SEC - 1); // sealed_at (unix seconds)
    expect(params[5]).toBe(NOW_MS / 1000); // received_at (unix seconds)
    expect(params[6]).toBe(1000); // propagation_ms
  });

  it('does not insert without the recordPropagation flag (stats/pending/latency path)', async () => {
    const { pool, query } = makePool();
    await upsertEthstatsNode(pool, liveBlockRecord(), NOW_MS, { nodeUpdate: true });

    const insert = query.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.block_propagation')
    );
    expect(insert).toBeUndefined();
  });

  it('does not insert when the stats-block guard rejects the record (replay)', async () => {
    const { pool, query } = makePool();
    const stale = { ...liveBlockRecord(), blockTime: NOW_SEC - MAX_BLOCK_AGE_SECONDS - 60 };
    await upsertEthstatsNode(pool, stale, NOW_MS, { recordPropagation: true });

    const insert = query.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.block_propagation')
    );
    expect(insert).toBeUndefined();
  });

  it('uses ON CONFLICT DO NOTHING so the first report keeps the earliest import time', async () => {
    const { pool, query } = makePool();
    await upsertEthstatsNode(pool, liveBlockRecord(), NOW_MS, { recordPropagation: true });

    const insert = query.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.block_propagation')
    );
    expect(insert![0]).toMatch(
      /ON CONFLICT \(node_id, chain_id, block_number\) DO NOTHING/i
    );
  });
});

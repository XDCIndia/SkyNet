/**
 * DB-backed tests for the migration-025 stats views:
 *   skynet.v_stats_nodes / skynet.v_stats_network / skynet.v_stats_charts
 *
 * These run against a REAL Postgres pointed to by TEST_DATABASE_URL (falling
 * back to DATABASE_URL when that is unset, as in CI) and are skipped entirely
 * when neither variable is set, so CI without a DB stays green.
 *
 * WARNING: the setup drops and recreates the `skynet` schema in the target
 * database (DROP SCHEMA skynet CASCADE). Point TEST_DATABASE_URL only at a
 * throwaway database, e.g.:
 *   TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/skynet_test \
 *     npx vitest run __tests__/lib/stats-views.test.ts
 *
 * Note: lib/test-utils.ts (global vitest setup) mocks the `pg` module, so the
 * real Pool is obtained via vi.importActual.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

// lib/test-utils.ts (global setup) stubs DATABASE_URL with a passwordless URL
// for import-time Pool construction — that stub must not defeat the skip guard
// (pg SCRAM rejects a missing password). Only run against a credentialed URL.
const HAS_REAL_TEST_DB = (() => {
  try {
    return !!TEST_DATABASE_URL && !!new URL(TEST_DATABASE_URL).password;
  } catch {
    return false; // malformed URL — skip rather than fail file load
  }
})();

// Fixed timestamps so propagation/block-time maths is exact. Anchored 10 min
// in the past (not a hardcoded date) because the 030+ views exclude blocks
// older than 1 hour (first_seen_at) / 1 day (block_ts) as replay data.
const T0 = new Date(Date.now() - 10 * 60 * 1000).toISOString(); // chain 50 block 1000 block_ts/first_seen_at

async function seed(pool: Pool): Promise<void> {
  // ─── Nodes ────────────────────────────────────────────────────────────────
  // behind-node   : active, 200 blocks behind the best (1000 vs 1200)
  // offline-node  : holds the best block but last_seen 10 min ago → offline
  // nullprop-node : active; its block hash has no stats_blocks row → NULL propagation
  // apothem-node  : second chain (51)
  const nodeIds: Record<string, string> = {};
  for (const n of [
    ['behind-node',   'fullnode',   'mainnet', 50, 'geth',   1000, '0xhash1000', 10, false, true,  'NOW()'],
    ['offline-node',  'masternode', 'mainnet', 50, 'geth',   1200, '0xhash1200', 25, false, true,  "NOW() - INTERVAL '10 minutes'"],
    ['nullprop-node', 'fullnode',   'mainnet', 50, 'erigon', 1199, '0xnomatch',   5, true,  true,  'NOW()'],
    ['apothem-node',  'fullnode',   'apothem', 51, 'geth',    500, '0xap500',     8, false, true,  'NOW()'],
  ] as const) {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO skynet.nodes
         (name, host, role, network, chain_id, client_type, client_version,
          block_height, block_hash, peer_count, is_syncing, is_active, last_seen,
          status, uptime_percent, mining, pending_tx)
       VALUES ($1, 'http://10.0.0.1:8545', $2, $3, $4, $5, 'test/1.0',
               $6, $7, $8, $9, $10, ${n[10]}, 'active', 99, true, 0)
       RETURNING id`,
      [n[0], n[1], n[2], n[3], n[4], n[5], n[6], n[7], n[8], n[9]]
    );
    const row = res.rows[0];
    if (!row) throw new Error(`failed to insert node ${n[0]}`);
    nodeIds[n[0]] = row.id;
  }

  // ─── stats_blocks ─────────────────────────────────────────────────────────
  // Chain 50: block 1000 (propagation anchor for behind-node) + 1156..1200
  // (46 blocks total → charts must cap at 40). block_ts for 1000 sits exactly
  // 2 s before block 1156 so ALL consecutive deltas are 2 s → avg_block_time_ms
  // = 2000. Miners alternate even→A/odd→B (block 1000 is even) → A=24, B=22.
  await pool.query(
    `INSERT INTO skynet.stats_blocks
       (chain_id, number, hash, miner, tx_count, gas_used, gas_limit, difficulty, block_ts, first_seen_at)
     VALUES (50, 1000, '0xhash1000', '0xminerA', 3, 84000, 30000000, 1000000,
             TIMESTAMPTZ '${T0}' + INTERVAL '310 seconds',
             TIMESTAMPTZ '${T0}' + INTERVAL '310 seconds')`
  );
  await pool.query(
    `INSERT INTO skynet.stats_blocks
       (chain_id, number, hash, miner, tx_count, gas_used, gas_limit, difficulty, block_ts, first_seen_at)
     SELECT 50, n,
            '0xhash' || n,
            CASE WHEN n % 2 = 0 THEN '0xminerA' ELSE '0xminerB' END,
            3, 84000, 30000000, 1000000,
            TIMESTAMPTZ '${T0}' + (n - 1000) * INTERVAL '2 seconds',
            TIMESTAMPTZ '${T0}' + (n - 1000) * INTERVAL '2 seconds' + INTERVAL '50 milliseconds'
     FROM generate_series(1156, 1200) AS n`
  );
  // Chain 51: blocks 498..500, 5 s apart → avg_block_time_ms = 5000.
  // Miners: D=2 blocks, E=1 → top_miners ordering check.
  await pool.query(
    `INSERT INTO skynet.stats_blocks
       (chain_id, number, hash, miner, tx_count, gas_used, gas_limit, difficulty, block_ts, first_seen_at)
     SELECT 51, n,
            '0xap' || n,
            CASE WHEN n = 500 THEN '0xminerE' ELSE '0xminerD' END,
            1, 21000, 30000000, 500000,
            TIMESTAMPTZ '${T0}' + (n - 498) * INTERVAL '5 seconds',
            TIMESTAMPTZ '${T0}' + (n - 498) * INTERVAL '5 seconds'
     FROM generate_series(498, 500) AS n`
  );

  // ─── node_metrics ─────────────────────────────────────────────────────────
  // behind-node: two rows — the view must pick the LATEST (DISTINCT ON).
  // Latest row received block 1000 exactly 150 ms after first_seen_at.
  await pool.query(
    `INSERT INTO skynet.node_metrics
       (node_id, block_height, block_hash, peer_count, tx_pool_pending,
        gas_price, rpc_latency_ms, is_syncing, collected_at, block_received_at)
     VALUES ($1, 999, '0xhash999', 9, 1, 100, 50, false,
             NOW() - INTERVAL '60 seconds', NOW() - INTERVAL '60 seconds')`,
    [nodeIds['behind-node']]
  );
  await pool.query(
    `INSERT INTO skynet.node_metrics
       (node_id, block_height, block_hash, peer_count, tx_pool_pending,
        gas_price, rpc_latency_ms, is_syncing, collected_at, block_received_at)
     VALUES ($1, 1000, '0xhash1000', 11, 4, 250, 42, false,
             NOW(), TIMESTAMPTZ '${T0}' + INTERVAL '310 seconds 150 milliseconds')`,
    [nodeIds['behind-node']]
  );
  // offline-node: received block 1200 300 ms after its first_seen_at
  // (first_seen = block_ts + 50 ms = T0 + 200*2s + 50ms → received = T0 + 6m40.35s).
  await pool.query(
    `INSERT INTO skynet.node_metrics
       (node_id, block_height, block_hash, peer_count, tx_pool_pending,
        gas_price, rpc_latency_ms, is_syncing, collected_at, block_received_at)
     VALUES ($1, 1200, '0xhash1200', 25, 0, 250, 30, false,
             NOW() - INTERVAL '10 minutes',
             TIMESTAMPTZ '${T0}' + INTERVAL '6 minutes 40 seconds 350 milliseconds')`,
    [nodeIds['offline-node']]
  );
  // nullprop-node: block hash has no stats_blocks row → propagation_ms NULL.
  await pool.query(
    `INSERT INTO skynet.node_metrics
       (node_id, block_height, block_hash, peer_count, tx_pool_pending,
        gas_price, rpc_latency_ms, is_syncing, collected_at, block_received_at)
     VALUES ($1, 1199, '0xnomatch', 5, 12, 250, 80, true, NOW(), NOW())`,
    [nodeIds['nullprop-node']]
  );
  // apothem-node: received block 500 100 ms after first_seen_at (= block_ts = T0+10s).
  await pool.query(
    `INSERT INTO skynet.node_metrics
       (node_id, block_height, block_hash, peer_count, tx_pool_pending,
        gas_price, rpc_latency_ms, is_syncing, collected_at, block_received_at)
     VALUES ($1, 500, '0xap500', 8, 1, 250, 60, false,
             NOW(), TIMESTAMPTZ '${T0}' + INTERVAL '10 seconds 100 milliseconds')`,
    [nodeIds['apothem-node']]
  );
}

describe.skipIf(!HAS_REAL_TEST_DB)('skynet stats views (migration 025) — real Postgres', () => {
  let pool: Pool;

  beforeAll(async () => {
    const { Pool: RealPool } = await vi.importActual<typeof import('pg')>('pg');
    pool = new RealPool({ connectionString: TEST_DATABASE_URL });
    await pool.query('DROP SCHEMA IF EXISTS skynet CASCADE');
    // schema.sql is the pg_dump of a from-scratch `db:migrate`, so it holds the
    // final views (025 + every later amendment). It sets a session-level empty
    // search_path, so reset it afterwards.
    const schemaSql = readFileSync(
      fileURLToPath(new URL('../../lib/db/schema.sql', import.meta.url)),
      'utf8'
    );
    await pool.query(`${schemaSql}\n;RESET search_path;`);
    await seed(pool);
  }, 60_000);

  afterAll(async () => {
    await pool.query('DROP SCHEMA IF EXISTS skynet CASCADE');
    await pool.end();
  });

  // ─── v_stats_nodes ──────────────────────────────────────────────────────────

  describe('v_stats_nodes', () => {
    it('returns exactly one row per node, even with multiple metrics rows', async () => {
      const res = await pool.query('SELECT name FROM skynet.v_stats_nodes');
      expect(res.rows).toHaveLength(4);
      const names = res.rows.map((r) => r.name).sort();
      expect(names).toEqual(['apothem-node', 'behind-node', 'nullprop-node', 'offline-node']);
    });

    it('uses the LATEST metrics row (DISTINCT ON) for block/peer data', async () => {
      const res = await pool.query(
        `SELECT block_height, peer_count, pending_tx, rpc_latency_ms
         FROM skynet.v_stats_nodes WHERE name = 'behind-node'`
      );
      expect(res.rows).toHaveLength(1);
      const row = res.rows[0];
      expect(Number(row.block_height)).toBe(1000); // not the older 999
      expect(Number(row.peer_count)).toBe(11);     // metrics overrides nodes.peer_count=10
      expect(Number(row.pending_tx)).toBe(4);      // tx_pool_pending
      expect(Number(row.rpc_latency_ms)).toBe(42);
    });

    it('computes propagation_ms for the node 200 blocks behind', async () => {
      const res = await pool.query(
        `SELECT propagation_ms FROM skynet.v_stats_nodes WHERE name = 'behind-node'`
      );
      expect(Number(res.rows[0].propagation_ms)).toBeCloseTo(150, 6);
    });

    it('yields NULL propagation_ms for the offline node (038 liveness gate)', async () => {
      // 038: propagation_ms is gated on the same 5-minute liveness window as
      // every sibling stat — offline-node (last_seen 10 min ago) is excluded.
      const res = await pool.query(
        `SELECT propagation_ms FROM skynet.v_stats_nodes WHERE name = 'offline-node'`
      );
      expect(res.rows[0].propagation_ms).toBeNull();
    });

    it('propagates NULL propagation_ms when the block hash has no stats_blocks row', async () => {
      const res = await pool.query(
        `SELECT propagation_ms FROM skynet.v_stats_nodes WHERE name = 'nullprop-node'`
      );
      expect(res.rows[0].propagation_ms).toBeNull();
    });

    it('joins propagation on the node chain_id (apothem node gets its own chain match)', async () => {
      const res = await pool.query(
        `SELECT propagation_ms FROM skynet.v_stats_nodes WHERE name = 'apothem-node'`
      );
      expect(Number(res.rows[0].propagation_ms)).toBeCloseTo(100, 6);
    });
  });

  // ─── v_stats_network ────────────────────────────────────────────────────────

  describe('v_stats_network', () => {
    it('returns one row per chain (2 chains seeded)', async () => {
      const res = await pool.query('SELECT chain_id FROM skynet.v_stats_network ORDER BY chain_id');
      expect(res.rows.map((r) => Number(r.chain_id))).toEqual([50, 51]);
    });

    it('chain 50: counts, best block, avg block time, avg propagation', async () => {
      const res = await pool.query('SELECT * FROM skynet.v_stats_network WHERE chain_id = 50');
      const row = res.rows[0];
      expect(Number(row.node_count)).toBe(3);
      expect(Number(row.active_count)).toBe(2);   // behind + nullprop; offline excluded
      expect(Number(row.syncing_count)).toBe(1);  // nullprop-node is_syncing
      expect(Number(row.offline_count)).toBe(1);  // offline-node (last_seen 10 min ago)
      // 030+ semantics: best_block counts only nodes seen in the last 5 min,
      // so offline-node's 1200 is excluded — nullprop-node's 1199 wins.
      expect(Number(row.best_block)).toBe(1199);
      expect(row.best_block_hash).toBe('0xnomatch');
      expect(Number(row.avg_block_time_ms)).toBeCloseTo(2000, 6);
      // AVG ignores NULL propagation; with 038 the offline node also yields
      // NULL, so only behind-node's 150 contributes (nullprop-node is NULL).
      expect(Number(row.avg_propagation_ms)).toBeCloseTo(150, 6);
    });

    it('chain 50: top_miners jsonb ordered by blocks desc', async () => {
      const res = await pool.query('SELECT top_miners FROM skynet.v_stats_network WHERE chain_id = 50');
      expect(res.rows[0].top_miners).toEqual([
        { miner: '0xminerA', blocks: 24 },
        { miner: '0xminerB', blocks: 22 },
      ]);
    });

    it('chain 51: single node, 5 s block time, miner ordering tie-free', async () => {
      const res = await pool.query('SELECT * FROM skynet.v_stats_network WHERE chain_id = 51');
      const row = res.rows[0];
      expect(Number(row.node_count)).toBe(1);
      expect(Number(row.active_count)).toBe(1);
      expect(Number(row.offline_count)).toBe(0);
      expect(Number(row.best_block)).toBe(500);
      expect(Number(row.avg_block_time_ms)).toBeCloseTo(5000, 6);
      expect(Number(row.avg_propagation_ms)).toBeCloseTo(100, 6);
      expect(row.top_miners).toEqual([
        { miner: '0xminerD', blocks: 2 },
        { miner: '0xminerE', blocks: 1 },
      ]);
    });
  });

  // ─── v_stats_charts ─────────────────────────────────────────────────────────

  describe('v_stats_charts', () => {
    it('caps at 40 rows per chain (46 blocks seeded on chain 50)', async () => {
      const res = await pool.query(
        'SELECT COUNT(*) AS c FROM skynet.v_stats_charts WHERE chain_id = 50'
      );
      expect(Number(res.rows[0].c)).toBe(40);
    });

    it('keeps the NEWEST 40 blocks (1161..1200) with correct 2 s block_time_ms', async () => {
      const res = await pool.query(
        `SELECT number, block_time_ms FROM skynet.v_stats_charts
         WHERE chain_id = 50 ORDER BY number`
      );
      expect(Number(res.rows[0].number)).toBe(1161);
      expect(Number(res.rows[res.rows.length - 1].number)).toBe(1200);
      // Oldest row of the window has NULL block_time_ms even though block 1160 exists.
      expect(res.rows[0].block_time_ms).toBeNull();
      for (const row of res.rows.slice(1)) {
        expect(Number(row.block_time_ms)).toBeCloseTo(2000, 6);
      }
    });

    it('chain 51: 3 rows, 5 s deltas, NULL only for the oldest block', async () => {
      const res = await pool.query(
        `SELECT number, block_time_ms FROM skynet.v_stats_charts
         WHERE chain_id = 51 ORDER BY number`
      );
      expect(res.rows).toHaveLength(3);
      expect(res.rows.map((r) => Number(r.number))).toEqual([498, 499, 500]);
      expect(res.rows[0].block_time_ms).toBeNull();
      expect(Number(res.rows[1].block_time_ms)).toBeCloseTo(5000, 6);
      expect(Number(res.rows[2].block_time_ms)).toBeCloseTo(5000, 6);
    });

    it('carries block metadata (miner, tx_count, gas_used, difficulty)', async () => {
      const res = await pool.query(
        `SELECT miner, tx_count, gas_used, difficulty FROM skynet.v_stats_charts
         WHERE chain_id = 50 AND number = 1200`
      );
      expect(res.rows[0].miner).toBe('0xminerA'); // 1200 is even
      expect(Number(res.rows[0].tx_count)).toBe(3);
      expect(Number(res.rows[0].gas_used)).toBe(84000);
      expect(Number(res.rows[0].difficulty)).toBe(1000000);
    });
  });

  // ─── migration 032: replay guards + height-0 handling (#515) ───────────────

  describe('replay guards (migration 032)', () => {
    it('top_miners excludes replayed historical blocks (old block_ts, fresh first_seen_at)', async () => {
      // A backfilling node replaying 2022 blocks with first_seen_at = now()
      // must not leak into "Top Miners" (live incident 2026-07-25, chain 50).
      await pool.query(
        `INSERT INTO skynet.stats_blocks
           (chain_id, number, hash, miner, tx_count, gas_used, gas_limit, difficulty, block_ts, first_seen_at)
         SELECT 50, 900000 + n, '0xreplay' || n, '0xreplayMiner', 1, 21000, 30000000, 500000,
                NOW() - INTERVAL '4 years' + n * INTERVAL '4 seconds',
                NOW()
         FROM generate_series(1, 30) AS n`
      );
      const res = await pool.query('SELECT top_miners FROM skynet.v_stats_network WHERE chain_id = 50');
      expect(res.rows[0].top_miners).toEqual([
        { miner: '0xminerA', blocks: 24 },
        { miner: '0xminerB', blocks: 22 },
      ]);
    });

    it('v_stats_nodes treats block_height 0 as unknown (NULL)', async () => {
      // Unsynced nodes report height 0; the view must show NULL ("—"), not a
      // real height that inflates "Behind".
      await pool.query(
        `INSERT INTO skynet.node_metrics
           (node_id, block_height, block_hash, peer_count, tx_pool_pending,
            gas_price, rpc_latency_ms, is_syncing, collected_at)
         SELECT id, 0, '0xzero', 3, 0, 250, 40, true, NOW() + INTERVAL '1 minute'
         FROM skynet.nodes WHERE name = 'apothem-node'`
      );
      const res = await pool.query(
        `SELECT block_height FROM skynet.v_stats_nodes WHERE name = 'apothem-node'`
      );
      expect(res.rows[0].block_height).toBeNull();
    });
  });

  // ─── migration 033: blocks_fresh chain-freshness signal (#523) ─────────────

  describe('chain freshness (migration 033)', () => {
    it('blocks_fresh is true for chains with guarded fresh blocks (50, 51)', async () => {
      const res = await pool.query(
        `SELECT chain_id, blocks_fresh FROM skynet.v_stats_network WHERE chain_id IN (50, 51) ORDER BY chain_id`
      );
      expect(res.rows).toEqual([
        { chain_id: '50', blocks_fresh: true },
        { chain_id: '51', blocks_fresh: true },
      ]);
    });

    it('blocks_fresh is false for a chain whose only blocks fail the replay guards', async () => {
      // A node reporting on chain 5151 whose only stats_blocks are replayed
      // history (old block_ts, fresh first_seen_at) — the live mainnet case
      // from 2026-07-25 (years-stale reporter shown as the live tip).
      await pool.query(
        `INSERT INTO skynet.nodes
           (name, host, role, network, chain_id, client_type, client_version,
            block_height, block_hash, peer_count, is_syncing, is_active, last_seen,
            status, uptime_percent, mining, pending_tx)
         VALUES ('stale-node', 'http://10.0.0.2:8545', 'fullnode', 'devnet', 5151,
                 'geth', 'test/1.0', 45909475, '0xstale', 5, false, true, NOW(),
                 'active', 100, true, 0)`
      );
      await pool.query(
        `INSERT INTO skynet.stats_blocks
           (chain_id, number, hash, miner, tx_count, gas_used, gas_limit, difficulty, block_ts, first_seen_at)
         SELECT 5151, 45909475 + n, '0xstalereplay' || n, '0xstaleMiner', 1, 21000, 30000000, 500000,
                NOW() - INTERVAL '4 years' + n * INTERVAL '2 seconds',
                NOW()
         FROM generate_series(1, 5) AS n`
      );
      const res = await pool.query(
        `SELECT blocks_fresh FROM skynet.v_stats_network WHERE chain_id = 5151`
      );
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0].blocks_fresh).toBe(false);
    });
  });
});

/**
 * scripts/seed-dev.ts
 *
 * Idempotent dev-data seed.  Run via dev-bootstrap.sh.
 *
 * Rules:
 *  - Skips entirely when skynet.nodes already has rows (don't clobber prod data).
 *  - Uses ON CONFLICT DO NOTHING for every insert so re-running is safe.
 *  - Inserts: 3 demo nodes + metrics + 2 alert rules (no incidents).
 */

import { Pool } from 'pg';

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    'postgresql://skynet:devonly_change_me@localhost:5433/skynet',
});

async function main(): Promise<void> {
  const client = await pool.connect();
  try {
    // ------------------------------------------------------------------
    // Guard: skip if any real nodes already exist
    // ------------------------------------------------------------------
    const { rows: existing } = await client.query(
      'SELECT 1 FROM skynet.nodes LIMIT 1'
    );
    if (existing.length > 0) {
      console.log(
        '[seed-dev] skynet.nodes already has data — skipping seed to avoid overwriting real data.'
      );
      return;
    }

    console.log('[seed-dev] Seeding demo data…');

    // ------------------------------------------------------------------
    // 3 demo nodes
    // ------------------------------------------------------------------
    await client.query(`
      INSERT INTO skynet.nodes
        (id, name, host, role, is_active, status, last_heartbeat, last_seen,
         block_height, peer_count, sync_percent, health_score,
         client_type, node_type, network, rpc_url,
         location_city, location_country)
      VALUES
        -- Mainnet fullnode
        ('aaaaaaaa-0000-4000-8000-000000000001',
         'demo-mainnet-full-01',
         '203.0.113.10',
         'fullnode',
         true, 'healthy', NOW() - INTERVAL '30 seconds', NOW(),
         89500000, 28, 100, 97,
         'geth', 'full', 'mainnet', 'http://203.0.113.10:8545',
         'Singapore', 'SG'),

        -- Apothem (testnet) fullnode
        ('bbbbbbbb-0000-4000-8000-000000000002',
         'demo-apothem-full-01',
         '198.51.100.20',
         'fullnode',
         true, 'healthy', NOW() - INTERVAL '45 seconds', NOW(),
         87200000, 14, 100, 91,
         'geth', 'full', 'apothem', 'http://198.51.100.20:8545',
         'Frankfurt', 'DE'),

        -- Masternode
        ('cccccccc-0000-4000-8000-000000000003',
         'demo-masternode-01',
         '192.0.2.30',
         'masternode',
         true, 'healthy', NOW() - INTERVAL '15 seconds', NOW(),
         89500001, 35, 100, 99,
         'geth', 'masternode', 'mainnet', 'http://192.0.2.30:8545',
         'Tokyo', 'JP')
      ON CONFLICT (name, chain_id) DO NOTHING
    `);

    // Fetch the IDs we just inserted (or that already existed)
    const { rows: nodeRows } = await client.query(
      `SELECT id, name FROM skynet.nodes
       WHERE name IN (
         'demo-mainnet-full-01',
         'demo-apothem-full-01',
         'demo-masternode-01'
       )`
    );

    // ------------------------------------------------------------------
    // Sample metrics for each node
    // node_metrics has no unique constraint — skip insert if the node
    // already has at least one metric row to keep the seed idempotent.
    // ------------------------------------------------------------------
    for (const node of nodeRows) {
      const { rows: metricCheck } = await client.query(
        'SELECT 1 FROM skynet.node_metrics WHERE node_id = $1 LIMIT 1',
        [node.id]
      );
      if (metricCheck.length > 0) continue;

      const params =
        node.name === 'demo-masternode-01'
          ? [node.id, 89500001, 35, 32.1, 58.4, 41.2, 180, 500]
          : node.name === 'demo-apothem-full-01'
          ? [node.id, 87200000, 14, 44.7, 71.2, 63.8, 350, 1000]
          : [node.id, 89500000, 28, 45.2, 62.1, 55.0, 280, 1000];

      await client.query(
        `INSERT INTO skynet.node_metrics
           (node_id, block_height, sync_percent, peer_count,
            cpu_percent, memory_percent, disk_percent,
            disk_used_gb, disk_total_gb, is_syncing, collected_at)
         VALUES ($1, $2, 100, $3, $4, $5, $6, $7, $8, false, NOW())`,
        params
      );
    }

    // ------------------------------------------------------------------
    // 2 global alert rules (node_id = NULL = applies to all nodes)
    // ------------------------------------------------------------------
    await client.query(`
      INSERT INTO skynet.alert_rules
        (node_id, type, condition, channels, is_active, cooldown_minutes)
      VALUES
        -- Rule 1: node_offline
        (NULL,
         'node_offline',
         '{"duration_minutes": 5}'::jsonb,
         '[{"type":"log"}]'::jsonb,
         true, 30),

        -- Rule 2: cpu_usage
        (NULL,
         'cpu_usage',
         '{"threshold": 90, "duration_minutes": 10}'::jsonb,
         '[{"type":"log"}]'::jsonb,
         true, 60)
      ON CONFLICT DO NOTHING
    `);

    console.log(
      `[seed-dev] Done. Inserted ${nodeRows.length} nodes + metrics + 2 alert rules.`
    );
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[seed-dev] Fatal error:', err.message);
  process.exit(1);
});

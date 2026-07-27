-- Migration 214 — re-apply the core indexes from 040_add_indexes.up.sql, which
-- was never picked up by the runner.
--
-- Same class of failure as #228 (001_add_data_retention.sql never applied).
-- Verified against a live database on 2026-07-27: all 15 indexes declared in
-- migrations/040_add_indexes.up.sql were absent from pg_indexes.
--
-- Measured impact of the missing idx_metrics_node_time alone: the /stats page's
-- backing views were taking ~50 seconds on a 113-node fleet.
--
--   EXPLAIN (ANALYZE) SELECT * FROM skynet.v_stats_nodes
--     -> Nested Loop Left Join (actual time=1022..51854 rows=113)
--          -> Seq Scan on node_metrics m (actual time=106..445 rows=31182 loops=113)
--                Filter: (node_id = n.id)
--                Rows Removed by Filter: 3492374
--     Execution Time: 51878 ms
--
-- The "latest metrics per node" LATERAL had no usable index, so it seq-scanned
-- 3.5M rows once per node (113 loops). idx_metrics_node_time turns each of
-- those scans into a single-row index lookup.
--
-- idx_api_keys_key is equally significant though less visible: without it every
-- authenticated API request seq-scans skynet.api_keys on the hot auth path.
--
-- All statements are IF NOT EXISTS, so this is safe to run on a database where
-- 040 did partially apply.
--
-- NOTE ON LOCKING: plain CREATE INDEX takes an ACCESS EXCLUSIVE lock and will
-- block writes to node_metrics for the duration of the build (seconds to a few
-- minutes at 3.5M rows). If this must be applied to a busy production database
-- without a write pause, run the equivalent CREATE INDEX CONCURRENTLY
-- statements by hand instead -- CONCURRENTLY cannot run inside the runner's
-- transaction, which is why it is not used here.

-- The hot path: "latest metrics for this node", used by v_stats_nodes,
-- v_stats_network, /api/v1/nodes/[id]/status and /api/v1/fleet/status.
CREATE INDEX IF NOT EXISTS idx_metrics_node_time
  ON skynet.node_metrics(node_id, collected_at DESC);

CREATE INDEX IF NOT EXISTS idx_metrics_collected_at
  ON skynet.node_metrics(collected_at DESC);

CREATE INDEX IF NOT EXISTS idx_peers_node_time
  ON skynet.peer_snapshots(node_id, collected_at DESC);

-- Auth hot path.
CREATE INDEX IF NOT EXISTS idx_api_keys_key  ON skynet.api_keys(key);
CREATE INDEX IF NOT EXISTS idx_api_keys_node ON skynet.api_keys(node_id);

-- Incident queries.
CREATE INDEX IF NOT EXISTS idx_incidents_status ON skynet.incidents(status, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_node   ON skynet.incidents(node_id);
CREATE INDEX IF NOT EXISTS idx_incidents_type   ON skynet.incidents(type);

-- Command queue polling (every agent heartbeat checks for pending commands).
CREATE INDEX IF NOT EXISTS idx_commands_node_status ON skynet.command_queue(node_id, status);
CREATE INDEX IF NOT EXISTS idx_commands_pending
  ON skynet.command_queue(status, created_at) WHERE status = 'pending';

-- Network health + masternode snapshots.
CREATE INDEX IF NOT EXISTS idx_health_time  ON skynet.network_health(collected_at DESC);
CREATE INDEX IF NOT EXISTS idx_mn_addr_time ON skynet.masternode_snapshots(address, collected_at DESC);
CREATE INDEX IF NOT EXISTS idx_mn_epoch     ON skynet.masternode_snapshots(epoch);

-- Node filters.
CREATE INDEX IF NOT EXISTS idx_nodes_active ON skynet.nodes(is_active);
CREATE INDEX IF NOT EXISTS idx_nodes_role   ON skynet.nodes(role);

ANALYZE skynet.node_metrics;
ANALYZE skynet.nodes;

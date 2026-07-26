-- XDC SkyNet Database Schema
-- Use a separate schema to not conflict with other applications

CREATE SCHEMA IF NOT EXISTS skynet;

-- Registered nodes (fleet)
CREATE TABLE IF NOT EXISTS skynet.nodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(100) NOT NULL UNIQUE,
  host VARCHAR(255) NOT NULL,  -- RPC endpoint URL
  role VARCHAR(20) NOT NULL CHECK (role IN ('masternode','fullnode','archive','rpc')),
  location_city VARCHAR(100),
  location_country VARCHAR(5),
  location_lat DOUBLE PRECISION,
  location_lng DOUBLE PRECISION,
  tags TEXT[] DEFAULT '{}',
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  -- ethstats node-level stats (migration 024)
  uptime_percent REAL,
  mining BOOLEAN,
  pending_tx INT,
  last_committed_number BIGINT,
  last_committed_round INT,
  last_committed_hash VARCHAR(66),
  node_ip VARCHAR(45)
);

-- Added after the original snapshot; required by the 031+ view definitions.
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS ipv4 INET;

-- Time-series node metrics (collected every 30s)
CREATE TABLE IF NOT EXISTS skynet.node_metrics (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  block_height BIGINT,
  sync_percent REAL,
  peer_count INT,
  cpu_percent REAL,
  memory_percent REAL,
  disk_percent REAL,
  disk_used_gb REAL,
  disk_total_gb REAL,
  tx_pool_pending INT,
  tx_pool_queued INT,
  gas_price BIGINT,
  tps REAL,
  rpc_latency_ms INT,
  is_syncing BOOLEAN,
  client_version VARCHAR(200),
  protocol_version VARCHAR(20),
  coinbase VARCHAR(50),
  collected_at TIMESTAMPTZ DEFAULT NOW(),
  -- ethstats block-level stats (migration 024)
  gas_used BIGINT,
  gas_limit BIGINT,
  difficulty NUMERIC,
  tx_count INT,
  block_time BIGINT,
  block_received_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_metrics_node_time ON skynet.node_metrics(node_id, collected_at DESC);

-- ethstats recent-block feed per chain (migration 024)
CREATE TABLE IF NOT EXISTS skynet.stats_blocks (
  chain_id INT NOT NULL,
  number BIGINT NOT NULL,
  hash VARCHAR(66) NOT NULL,
  miner VARCHAR(66),
  tx_count INT,
  gas_used BIGINT,
  gas_limit BIGINT,
  difficulty NUMERIC,
  block_ts TIMESTAMPTZ,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain_id, hash)
);
CREATE INDEX IF NOT EXISTS idx_stats_blocks_chain_number ON skynet.stats_blocks(chain_id, number DESC);
-- 036: freshness index — every stats view filters on first_seen_at.
CREATE INDEX IF NOT EXISTS idx_stats_blocks_first_seen ON skynet.stats_blocks(chain_id, first_seen_at DESC);

-- Peer snapshots
CREATE TABLE IF NOT EXISTS skynet.peer_snapshots (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  peer_enode TEXT NOT NULL,
  peer_name VARCHAR(200),
  remote_ip VARCHAR(45),
  remote_port INT,
  client_version VARCHAR(200),
  protocols TEXT[], -- e.g. ['eth/62','eth/63','eth/100']
  direction VARCHAR(10), -- 'inbound' or 'outbound'
  latency_ms INT,
  country VARCHAR(5),
  city VARCHAR(100),
  asn VARCHAR(50),
  score INT DEFAULT 50,
  collected_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_peers_node_time ON skynet.peer_snapshots(node_id, collected_at DESC);

-- Incidents (auto-detected + manual)
CREATE TABLE IF NOT EXISTS skynet.incidents (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  type VARCHAR(50) NOT NULL, -- sync_stall, peer_drop, disk_pressure, memory_high, block_drift, fork_detected
  severity VARCHAR(10) NOT NULL CHECK (severity IN ('critical','warning','info')),
  title VARCHAR(200) NOT NULL,
  description TEXT,
  suggested_fix TEXT,
  status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active','acknowledged','resolved')),
  detected_at TIMESTAMPTZ DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  auto_detected BOOLEAN DEFAULT true
);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON skynet.incidents(status, detected_at DESC);

-- Network health snapshots (aggregated, every 5 min)
CREATE TABLE IF NOT EXISTS skynet.network_health (
  id BIGSERIAL PRIMARY KEY,
  health_score INT, -- 0-100
  total_nodes INT,
  healthy_nodes INT,
  degraded_nodes INT,
  offline_nodes INT,
  total_peers INT,
  avg_block_height BIGINT,
  max_block_height BIGINT,
  nakamoto_coefficient INT,
  avg_sync_percent REAL,
  avg_rpc_latency_ms INT,
  collected_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_health_time ON skynet.network_health(collected_at DESC);

-- Banned peers
CREATE TABLE IF NOT EXISTS skynet.banned_peers (
  id SERIAL PRIMARY KEY,
  enode TEXT NOT NULL UNIQUE,
  remote_ip VARCHAR(45),
  reason VARCHAR(200),
  banned_at TIMESTAMPTZ DEFAULT NOW(),
  banned_by VARCHAR(100) DEFAULT 'auto'
);

-- Upgrade plans
CREATE TABLE IF NOT EXISTS skynet.upgrade_plans (
  id SERIAL PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  target_version VARCHAR(50),
  strategy VARCHAR(20) DEFAULT 'rolling', -- rolling, canary, blue-green
  node_ids UUID[],
  status VARCHAR(20) DEFAULT 'planned', -- planned, in_progress, completed, failed
  scheduled_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Create a function to update updated_at timestamp
CREATE OR REPLACE FUNCTION skynet.update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ language 'plpgsql';

-- Create trigger for nodes table
DROP TRIGGER IF EXISTS update_nodes_updated_at ON skynet.nodes;
CREATE TRIGGER update_nodes_updated_at
    BEFORE UPDATE ON skynet.nodes
    FOR EACH ROW
    EXECUTE FUNCTION skynet.update_updated_at_column();

-- API keys for node authentication
CREATE TABLE IF NOT EXISTS skynet.api_keys (
  id SERIAL PRIMARY KEY,
  key VARCHAR(64) NOT NULL UNIQUE,
  node_id UUID REFERENCES skynet.nodes(id),
  name VARCHAR(100),
  permissions TEXT[] DEFAULT '{heartbeat,metrics,notifications}',
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_api_keys_key ON skynet.api_keys(key);
CREATE INDEX IF NOT EXISTS idx_api_keys_node ON skynet.api_keys(node_id);

-- Command queue for remote node control
CREATE TABLE IF NOT EXISTS skynet.command_queue (
  id SERIAL PRIMARY KEY,
  node_id UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  command VARCHAR(50) NOT NULL,
  params JSONB DEFAULT '{}',
  status VARCHAR(20) DEFAULT 'pending' CHECK (status IN ('pending','sent','completed','failed')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  result JSONB
);
CREATE INDEX IF NOT EXISTS idx_commands_node_status ON skynet.command_queue(node_id, status);
CREATE INDEX IF NOT EXISTS idx_commands_pending ON skynet.command_queue(status, created_at) WHERE status = 'pending';

-- Masternode snapshots for historical tracking
CREATE TABLE IF NOT EXISTS skynet.masternode_snapshots (
  id BIGSERIAL PRIMARY KEY,
  address VARCHAR(42) NOT NULL,
  status VARCHAR(20) NOT NULL CHECK (status IN ('active','standby','penalized')),
  owner VARCHAR(42),
  stake_xdc NUMERIC(30,2),
  voter_count INT DEFAULT 0,
  ethstats_name VARCHAR(200),
  epoch INT,
  round INT,
  block_number BIGINT,
  collected_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mn_addr_time ON skynet.masternode_snapshots(address, collected_at DESC);
CREATE INDEX IF NOT EXISTS idx_mn_epoch ON skynet.masternode_snapshots(epoch);

-- Migration tracking
CREATE TABLE IF NOT EXISTS skynet.migrations (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL UNIQUE,
  applied_at TIMESTAMPTZ DEFAULT NOW()
);

-- Insert initial migration record
INSERT INTO skynet.migrations (name) VALUES ('001_initial_schema')
ON CONFLICT (name) DO NOTHING;

-- ─── ethstats stats views (migration 025) ────────────────────────────────────
-- Defensive column adds: the ethstats ingestion path writes these skynet.nodes
-- columns and the live database has them, but the base CREATE TABLE above
-- predates them. Added here idempotently so the views below load clean.
-- block_hash mirrors migrations 003 (node_metrics) and 022 (nodes).
ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS network       VARCHAR(50),
  ADD COLUMN IF NOT EXISTS chain_id      BIGINT,
  ADD COLUMN IF NOT EXISTS client_type   VARCHAR(50),
  ADD COLUMN IF NOT EXISTS coinbase      VARCHAR(50),
  ADD COLUMN IF NOT EXISTS last_seen     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS block_height  BIGINT,
  ADD COLUMN IF NOT EXISTS block_hash    VARCHAR(66),
  ADD COLUMN IF NOT EXISTS peer_count    INT,
  ADD COLUMN IF NOT EXISTS status        VARCHAR(20),
  ADD COLUMN IF NOT EXISTS client_version VARCHAR(100),
  ADD COLUMN IF NOT EXISTS is_syncing    BOOLEAN;

ALTER TABLE skynet.node_metrics
  ADD COLUMN IF NOT EXISTS block_hash    VARCHAR(66);

-- Views synced with migration 038 (031 dedup + 032 replay guards / height-0
-- NULL + 033 blocks_fresh chain-freshness signal + 034 propagation clamp +
-- 037 (chain_id, name) DISTINCT ON key + 038 propagation freshness gate).
CREATE OR REPLACE VIEW skynet.v_stats_nodes AS
SELECT DISTINCT ON (chain_id, name) *
FROM (
SELECT
  n.name,
  n.chain_id,
  n.network,
  COALESCE(NULLIF(n.node_ip, ''), host(n.ipv4)) AS node_ip,
  n.coinbase,
  n.client_type,
  n.client_version,
  -- #515: height 0 = unknown (unsynced reporters), not a real height
  NULLIF(COALESCE(lm.block_height, n.block_height), 0) AS block_height,
  COALESCE(lm.block_hash,   n.block_hash)      AS block_hash,
  COALESCE(lm.peer_count,   n.peer_count)      AS peer_count,
  COALESCE(lm.tx_pool_pending, n.pending_tx)   AS pending_tx,
  lm.gas_price,
  lm.rpc_latency_ms,
  COALESCE(lm.is_syncing,   n.is_syncing)      AS is_syncing,
  (n.is_active AND n.last_seen >= NOW() - INTERVAL '5 minutes') AS is_active,
  n.mining,
  n.uptime_percent,
  n.last_committed_number,
  n.last_committed_round,
  n.last_committed_hash,
  -- #537 (034): clamp at 0 — insert order can make block_received_at precede
  -- first_seen_at by a few ms for the first reporter of a block.
  -- #608 (038): NULL for nodes outside the 5-minute liveness window.
  CASE
    WHEN sb.first_seen_at IS NOT NULL AND lm.block_received_at IS NOT NULL
         AND n.last_seen >= NOW() - INTERVAL '5 minutes'
    THEN GREATEST(0, EXTRACT(EPOCH FROM (lm.block_received_at - sb.first_seen_at)) * 1000)
  END                                          AS propagation_ms,
  n.location_lat,
  n.location_lng,
  n.location_country,
  n.last_seen
FROM skynet.nodes n
LEFT JOIN LATERAL (
  SELECT
    m.block_height,
    m.block_hash,
    m.peer_count,
    m.tx_pool_pending,
    m.gas_price,
    m.rpc_latency_ms,
    m.is_syncing,
    m.block_received_at
  FROM skynet.node_metrics m
  WHERE m.node_id = n.id
  ORDER BY m.collected_at DESC
  LIMIT 1
) lm ON true
LEFT JOIN skynet.stats_blocks sb
  ON sb.chain_id = n.chain_id
 AND sb.hash     = lm.block_hash
) dedup_base
ORDER BY chain_id, name,
         (block_height IS NULL), block_height DESC NULLS LAST, last_seen DESC NULLS LAST;

CREATE OR REPLACE VIEW skynet.v_stats_network AS
WITH recent_blocks AS (
  SELECT chain_id, number, hash, miner, block_ts,
         LAG(block_ts) OVER (PARTITION BY chain_id ORDER BY number, hash) AS prev_ts,
         ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY number DESC, hash) AS rn
  FROM skynet.stats_blocks
  WHERE number > 0
    AND block_ts > '2001-01-01'::timestamptz
    AND first_seen_at >= NOW() - INTERVAL '1 hour'
    AND block_ts >= NOW() - INTERVAL '1 day'
    AND block_ts >= first_seen_at - INTERVAL '10 minutes'
),
-- #523: chains with at least one block passing the replay guards = fresh.
fresh_chains AS (
  SELECT DISTINCT chain_id FROM recent_blocks
),
block_times AS (
  SELECT chain_id,
         AVG(EXTRACT(EPOCH FROM (block_ts - prev_ts)) * 1000) AS avg_block_time_ms
  FROM recent_blocks
  WHERE prev_ts IS NOT NULL
    AND block_ts > prev_ts
    AND block_ts - prev_ts <= INTERVAL '120 seconds'
  GROUP BY chain_id
),
miner_counts AS (
  SELECT chain_id,
         jsonb_agg(
           jsonb_build_object('miner', miner, 'blocks', blocks)
           ORDER BY blocks DESC, miner
         ) AS top_miners
  FROM (
    SELECT chain_id,
           miner,
           COUNT(*) AS blocks,
           ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY COUNT(*) DESC, miner) AS rn
    FROM skynet.stats_blocks
    WHERE miner IS NOT NULL
      AND number > 0
      AND first_seen_at >= NOW() - INTERVAL '1 hour'
      -- #515: same replay guards as recent_blocks — a backfilling node's
      -- historical blocks must not count toward "Top Miners"
      AND block_ts >= NOW() - INTERVAL '1 day'
      AND block_ts >= first_seen_at - INTERVAL '10 minutes'
    GROUP BY chain_id, miner
  ) m
  WHERE rn <= 5
  GROUP BY chain_id
)
SELECT
  v.chain_id,
  COUNT(*)                                                          AS node_count,
  COUNT(*) FILTER (
    WHERE v.is_active AND v.last_seen >= NOW() - INTERVAL '5 minutes'
  )                                                                 AS active_count,
  COUNT(*) FILTER (
    WHERE v.is_syncing AND v.last_seen >= NOW() - INTERVAL '5 minutes'
  )                                                                 AS syncing_count,
  COUNT(*) FILTER (
    WHERE v.last_seen IS NULL OR v.last_seen < NOW() - INTERVAL '5 minutes'
  )                                                                 AS offline_count,
  MAX(v.block_height) FILTER (
    WHERE v.last_seen >= NOW() - INTERVAL '5 minutes'
  )                                                                 AS best_block,
  (ARRAY_AGG(v.block_hash ORDER BY v.block_height DESC NULLS LAST)
    FILTER (WHERE v.last_seen >= NOW() - INTERVAL '5 minutes'))[1]  AS best_block_hash,
  bt.avg_block_time_ms,
  AVG(v.propagation_ms) FILTER (WHERE v.propagation_ms BETWEEN 0 AND 60000)
                                                                    AS avg_propagation_ms,
  mc.top_miners,
  (fc.chain_id IS NOT NULL)                                         AS blocks_fresh
FROM skynet.v_stats_nodes v
LEFT JOIN block_times  bt ON bt.chain_id = v.chain_id
LEFT JOIN miner_counts mc ON mc.chain_id = v.chain_id
LEFT JOIN fresh_chains fc ON fc.chain_id = v.chain_id
WHERE v.chain_id IS NOT NULL
GROUP BY v.chain_id, bt.avg_block_time_ms, mc.top_miners, fc.chain_id;


-- Last 40 FRESH blocks per chain_id for charts (#537, 034): same guard set as
-- v_stats_network.recent_blocks — without it a stale chain renders its old
-- series as the live chart.
CREATE OR REPLACE VIEW skynet.v_stats_charts AS
WITH ranked AS (
  SELECT
    chain_id,
    number,
    hash,
    miner,
    difficulty,
    tx_count,
    gas_used,
    block_ts,
    first_seen_at,
    ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY number DESC, hash) AS rn,
    LAG(block_ts)  OVER (PARTITION BY chain_id ORDER BY number, hash)    AS prev_ts
  FROM skynet.stats_blocks
  WHERE number > 0
    AND block_ts > '2001-01-01'::timestamptz
    AND first_seen_at >= NOW() - INTERVAL '1 hour'
    AND block_ts >= NOW() - INTERVAL '1 day'
    AND block_ts >= first_seen_at - INTERVAL '10 minutes'
)
SELECT
  chain_id,
  number,
  hash,
  miner,
  CASE
    WHEN rn < 40 AND prev_ts IS NOT NULL
         AND block_ts > prev_ts
         AND block_ts - prev_ts <= INTERVAL '120 seconds'
    THEN EXTRACT(EPOCH FROM (block_ts - prev_ts)) * 1000
  END AS block_time_ms,
  difficulty,
  tx_count,
  gas_used,
  block_ts,
  first_seen_at
FROM ranked
WHERE rn <= 40;


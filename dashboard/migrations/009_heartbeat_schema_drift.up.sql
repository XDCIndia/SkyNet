-- Migration #207 — close the schema drift that makes every heartbeat 500.
--
-- The heartbeat route (`app/api/v1/nodes/heartbeat/route.ts`) writes a
-- superset of columns/tables that prior migrations never created. Result:
-- every registered node fails its first heartbeat with
-- "Failed to process heartbeat" and never goes `active` on the dashboard.
--
-- This migration brings the live schema up to what the route expects.
-- All ADDs use IF NOT EXISTS so it is safe to re-run.

-- ─── skynet.nodes: sync-progress + health-score columns ──────────────────────

ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS is_syncing             BOOLEAN,
  ADD COLUMN IF NOT EXISTS health_score           INT,
  -- The heartbeat route upserts nodes.ipv4 and the v_stats_* views (030+)
  -- read it via COALESCE(NULLIF(n.node_ip,''), host(n.ipv4)); it was only
  -- ever added to node_metrics below, which broke fresh-DB migration runs.
  ADD COLUMN IF NOT EXISTS ipv4                   INET,
  ADD COLUMN IF NOT EXISTS sync_started_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sync_start_block       BIGINT,
  ADD COLUMN IF NOT EXISTS sync_target_block      BIGINT,
  ADD COLUMN IF NOT EXISTS sync_completed_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sync_duration_seconds  INT;

-- ─── skynet.node_metrics: identity + DB + consensus columns ──────────────────

ALTER TABLE skynet.node_metrics
  -- Identity copies the route writes per-row (denormalized for fast queries)
  ADD COLUMN IF NOT EXISTS client_type        VARCHAR(50),
  ADD COLUMN IF NOT EXISTS node_type          VARCHAR(50),
  ADD COLUMN IF NOT EXISTS ipv4               INET,
  -- Database-size telemetry (from agent's db collection)
  ADD COLUMN IF NOT EXISTS db_engine          VARCHAR(50),
  ADD COLUMN IF NOT EXISTS db_total_size      BIGINT,
  ADD COLUMN IF NOT EXISTS db_chaindata_size  BIGINT,
  ADD COLUMN IF NOT EXISTS db_ancient_size    BIGINT,
  ADD COLUMN IF NOT EXISTS db_state_size      BIGINT,
  -- Consensus snapshot from heartbeat body.consensus.{epoch,round,v2Active,epochProgress}
  -- Note: prior migration 004 added epoch_number/round_number; the route writes the
  -- consensus_* prefix. Add the consensus_* columns so both readers can coexist; a
  -- follow-up cleanup PR can pick one set and drop the other.
  ADD COLUMN IF NOT EXISTS consensus_epoch    INT,
  ADD COLUMN IF NOT EXISTS consensus_round    INT,
  ADD COLUMN IF NOT EXISTS consensus_v2       BOOLEAN,
  ADD COLUMN IF NOT EXISTS epoch_progress     REAL,
  ADD COLUMN IF NOT EXISTS chain_id           BIGINT;

-- Index for time-series queries that filter on client_type
CREATE INDEX IF NOT EXISTS idx_metrics_client_time
  ON skynet.node_metrics (client_type, collected_at DESC);

-- ─── skynet.db_size_history: missing entirely ───────────────────────────────

CREATE TABLE IF NOT EXISTS skynet.db_size_history (
  id              BIGSERIAL    PRIMARY KEY,
  node_id         UUID         NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  total_size      BIGINT,
  chaindata_size  BIGINT,
  ancient_size    BIGINT,
  recorded_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_db_size_history_node_time
  ON skynet.db_size_history (node_id, recorded_at DESC);

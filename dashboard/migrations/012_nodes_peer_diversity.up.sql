-- Migration #217 — add per-client peer-count columns to skynet.nodes.
--
-- /api/v1/nodes/[id]/peers and the [id]/heartbeat route SELECT/UPDATE
-- five columns (peer_geth, peer_erigon, peer_nm, peer_reth, peer_unknown)
-- that no prior migration created. The peers panel on the node-detail
-- page 500s without them.
--
-- These are denormalized peer-diversity counts that the agent reports
-- per heartbeat. Default 0 so existing rows have valid values.
-- Idempotent — safe to re-run.

ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS peer_geth     INT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS peer_erigon   INT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS peer_nm       INT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS peer_reth     INT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS peer_unknown  INT DEFAULT 0;

-- The /api/v1/nodes/[id]/peers route also SELECTs per-peer client_type
-- from skynet.peer_snapshots. The table only had client_version; the
-- normalized type bucket is a separate column the agent populates.
ALTER TABLE skynet.peer_snapshots
  ADD COLUMN IF NOT EXISTS client_type VARCHAR(50);

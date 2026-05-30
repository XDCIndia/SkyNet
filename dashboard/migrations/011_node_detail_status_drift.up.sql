-- Migration — close remaining schema drift surfaced by the node-detail page.
--
-- /nodes/[id] renders 200 but the underlying /api/v1/nodes/[id]/status
-- route 500s with "column does not exist" because the route SELECTs more
-- columns than any prior migration created. This migration adds the
-- columns the status query needs, on both nodes and node_metrics.
--
-- All ADDs use IF NOT EXISTS — idempotent / safe to re-run.

-- ─── skynet.nodes — OS metadata + denormalized DB sizes ──────────────────────

ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS os_info            JSONB,
  ADD COLUMN IF NOT EXISTS db_total_size      BIGINT,
  ADD COLUMN IF NOT EXISTS db_chaindata_size  BIGINT,
  ADD COLUMN IF NOT EXISTS db_ancient_size    BIGINT;

-- ─── skynet.node_metrics — OS / security / storage telemetry ────────────────

ALTER TABLE skynet.node_metrics
  ADD COLUMN IF NOT EXISTS ipv6              INET,
  ADD COLUMN IF NOT EXISTS security_score    INT,
  ADD COLUMN IF NOT EXISTS security_issues   JSONB,
  ADD COLUMN IF NOT EXISTS storage_model     VARCHAR(100),
  ADD COLUMN IF NOT EXISTS mount_point       VARCHAR(255),
  ADD COLUMN IF NOT EXISTS mount_percent     REAL;

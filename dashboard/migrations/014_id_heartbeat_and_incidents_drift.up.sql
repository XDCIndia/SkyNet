-- Migration — close remaining schema drift on the per-node heartbeat path.
--
-- The agent on a real node calls /api/v1/nodes/[id]/heartbeat and
-- /api/v1/incidents (deduped via fingerprint). Both routes 500 every
-- ~30 seconds because they write to columns no migration created:
--
--   [Heartbeat:<uuid>] error: column "os_type" does not exist
--   Error processing incident: error: column "fingerprint" does not exist
--
-- The /api/v1/nodes/[id]/heartbeat UPDATE denormalizes the latest
-- metric snapshot onto skynet.nodes (different philosophy from the
-- public /api/v1/nodes/heartbeat which only touches node_metrics).
-- /api/v1/incidents POST treats `fingerprint` as the dedup key and
-- maintains a small set of incident-lifecycle columns alongside it.
--
-- All ADDs use IF NOT EXISTS — safe to re-run.

-- ─── skynet.nodes — OS + denormalized metric fields ──────────────────────────

ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS os_type           VARCHAR(50),
  ADD COLUMN IF NOT EXISTS os_release        VARCHAR(100),
  ADD COLUMN IF NOT EXISTS os_arch           VARCHAR(20),
  ADD COLUMN IF NOT EXISTS kernel_version    VARCHAR(100),
  ADD COLUMN IF NOT EXISTS cpu_percent       REAL,
  ADD COLUMN IF NOT EXISTS memory_percent    REAL,
  ADD COLUMN IF NOT EXISTS disk_percent      REAL,
  ADD COLUMN IF NOT EXISTS disk_used_gb      REAL,
  ADD COLUMN IF NOT EXISTS disk_total_gb     REAL,
  ADD COLUMN IF NOT EXISTS security_score    INT,
  ADD COLUMN IF NOT EXISTS security_issues   JSONB,
  ADD COLUMN IF NOT EXISTS stalled           BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_restart      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS fingerprint       TEXT;

-- ─── skynet.incidents — dedup + lifecycle columns the POST route uses ──────

ALTER TABLE skynet.incidents
  ADD COLUMN IF NOT EXISTS fingerprint        TEXT,
  ADD COLUMN IF NOT EXISTS message            TEXT,
  ADD COLUMN IF NOT EXISTS context            JSONB,
  ADD COLUMN IF NOT EXISTS context_history    JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS occurrence_count   INT  DEFAULT 1,
  ADD COLUMN IF NOT EXISTS first_seen         TIMESTAMPTZ DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS heal_action        TEXT,
  ADD COLUMN IF NOT EXISTS heal_success       BOOLEAN,
  ADD COLUMN IF NOT EXISTS heal_attempts      INT  DEFAULT 0;

-- Dedup by (node_id, fingerprint) for active incidents
CREATE INDEX IF NOT EXISTS idx_incidents_fingerprint_node_active
  ON skynet.incidents (node_id, fingerprint, status)
  WHERE fingerprint IS NOT NULL AND status IN ('active', 'open');

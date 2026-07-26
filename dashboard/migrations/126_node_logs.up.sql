-- Migration 126 (up): create skynet.node_logs (Issue #369).
--
-- The Invalid Ancestor detector (services/background-jobs.ts, Issue #34)
-- polls skynet.node_logs every 5 minutes for 'invalid ancestor' log lines,
-- but the table never existed, so the detector silently no-oped on
-- `.catch(() => ({ rows: [] }))`. This creates the table so log shippers
-- (agents) can persist node log lines and the detector actually works.

CREATE TABLE IF NOT EXISTS skynet.node_logs (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  log_line TEXT NOT NULL,
  level VARCHAR(10),
  collected_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Detector scans recent rows per node: collected_at window + node join.
CREATE INDEX IF NOT EXISTS idx_node_logs_collected_at
  ON skynet.node_logs (collected_at DESC);

CREATE INDEX IF NOT EXISTS idx_node_logs_node_collected
  ON skynet.node_logs (node_id, collected_at DESC);

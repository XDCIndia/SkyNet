-- Issue #730: Node config drift detection vs fleet baseline.
--
-- The agent (agent/drift.go) diffs each node's effective runtime config
-- against a declared desired-state baseline and attaches a config_drift
-- section to its heartbeat. The /api/v1/nodes/heartbeat route persists it:
--
--   skynet.node_config_drift         — latest drift status per node (upsert)
--   skynet.node_config_drift_history — one row per *change* of the drift
--                                      signature (append-only audit trail)
--
-- Divergence also fires a deduped alert into skynet.alerts
-- (rule_type 'config_drift'; severity = worst item: chain config hash
-- mismatch = critical) which auto-resolves when the node matches its
-- baseline again.

CREATE TABLE IF NOT EXISTS skynet.node_config_drift (
  node_id          UUID PRIMARY KEY REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  baseline_version INTEGER NOT NULL,
  role             TEXT,
  ok               BOOLEAN NOT NULL,
  items            JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [{field, expected, actual, severity}]
  checked_at       TIMESTAMPTZ NOT NULL,                -- agent-side check timestamp
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()   -- when the dashboard last received a report
);

COMMENT ON TABLE skynet.node_config_drift IS 'Issue #730: latest effective-vs-baseline config drift status per node, reported by the agent via heartbeat';

CREATE TABLE IF NOT EXISTS skynet.node_config_drift_history (
  id               BIGSERIAL PRIMARY KEY,
  node_id          UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  baseline_version INTEGER NOT NULL,
  ok               BOOLEAN NOT NULL,
  items            JSONB NOT NULL DEFAULT '[]'::jsonb,
  checked_at       TIMESTAMPTZ NOT NULL,
  recorded_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_config_drift_history_node
  ON skynet.node_config_drift_history (node_id, recorded_at DESC);

-- Fleet view: which nodes are currently drifted.
CREATE INDEX IF NOT EXISTS idx_config_drift_not_ok
  ON skynet.node_config_drift (node_id)
  WHERE ok = false;

COMMENT ON TABLE skynet.node_config_drift_history IS 'Issue #730: append-only audit trail of config drift status changes (one row per drift-signature change)';

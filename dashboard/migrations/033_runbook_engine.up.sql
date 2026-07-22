-- Auto-Runbook Engine: runbook definitions + execution runs
-- Runbooks start in 'dry-run' mode (simulate-only) and must be explicitly
-- switched to 'live' by an operator before any real action executes.

CREATE TABLE IF NOT EXISTS skynet.runbooks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug VARCHAR(50) NOT NULL UNIQUE,
  name VARCHAR(150) NOT NULL,
  description TEXT,
  trigger_type VARCHAR(50) NOT NULL,        -- sync_stall | peer_drop | node_offline
  mode VARCHAR(10) NOT NULL DEFAULT 'dry-run' CHECK (mode IN ('dry-run','live')),
  steps JSONB NOT NULL,                      -- [{action, params}]
  approval_timeout_minutes INT DEFAULT 15,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS skynet.runbook_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  runbook_id UUID NOT NULL REFERENCES skynet.runbooks(id) ON DELETE CASCADE,
  node_id UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  node_name VARCHAR(100),
  trigger_alert_id BIGINT,  -- matches skynet.alerts.id BIGSERIAL (#451)
  trigger_type VARCHAR(50) NOT NULL,
  mode VARCHAR(10) NOT NULL,                 -- mode snapshot at run start
  status VARCHAR(20) NOT NULL DEFAULT 'running'
    CHECK (status IN ('running','awaiting_approval','completed','failed','aborted','rejected')),
  current_step INT DEFAULT 0,
  trigger_block_height BIGINT,
  pending_action VARCHAR(50),
  approval_requested_at TIMESTAMPTZ,
  approved_by VARCHAR(100),
  log JSONB NOT NULL DEFAULT '[]'::jsonb,    -- [{ts, step, action, result, detail, simulated}]
  next_wake_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_rb_runs_status ON skynet.runbook_runs(status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_rb_runs_node ON skynet.runbook_runs(node_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_rb_runs_wake ON skynet.runbook_runs(next_wake_at)
  WHERE status = 'running' AND next_wake_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_rb_active_run
  ON skynet.runbook_runs(node_id, trigger_type)
  WHERE status IN ('running','awaiting_approval');

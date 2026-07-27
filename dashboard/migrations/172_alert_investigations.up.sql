-- Migration 172 (up): autonomous alert-investigation agent (issue #746).
--
-- When an alert fires, the investigation agent (lib/alert-investigator.ts)
-- gathers evidence around the firing — the alert row itself, the node's
-- recent metric history, other active alerts on the same node, recurrence of
-- the same fingerprint — runs a deterministic root-cause heuristic over that
-- context and stores a human-readable evidence report.
--
--   skynet.alert_investigations — one row per investigation of one alert.
--   `evidence` is the machine-readable item list the report was rendered
--   from; `report` is the rendered text. Investigations are deterministic
--   template renders (not free-form LLM output), so they are safe to run
--   unattended the moment an alert fires. `triggered_by` distinguishes
--   automatic (on-fire) investigations from manual re-runs via the API.

CREATE TABLE IF NOT EXISTS skynet.alert_investigations (
  id BIGSERIAL PRIMARY KEY,
  alert_id BIGINT NOT NULL REFERENCES skynet.alerts(id) ON DELETE CASCADE,
  -- 'completed' = report rendered; 'failed' = evidence gathering/rendering
  -- failed (see `error`) — the row is kept so the failure is auditable.
  status VARCHAR(12) NOT NULL DEFAULT 'completed'
    CHECK (status IN ('completed', 'failed')),
  -- One-line probable root cause from the heuristic engine, e.g.
  -- "resource exhaustion preceding outage (cpu saturated)".
  probable_cause TEXT,
  confidence VARCHAR(10) NOT NULL DEFAULT 'low'
    CHECK (confidence IN ('low', 'medium', 'high')),
  -- Machine-readable evidence items: [{source, summary, detail?}, ...].
  evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Rendered evidence report (markdown-ish plain text) for operators.
  report TEXT NOT NULL DEFAULT '',
  -- 'auto' = investigated when the alert fired; 'manual' = via the API.
  triggered_by VARCHAR(10) NOT NULL DEFAULT 'auto'
    CHECK (triggered_by IN ('auto', 'manual')),
  -- Failure detail when status = 'failed'.
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_alert_investigations_alert
  ON skynet.alert_investigations (alert_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_alert_investigations_created
  ON skynet.alert_investigations (created_at DESC);

-- Grant permissions to the gateway role if it exists.
-- The role is present in production but not in local dev — skip silently if missing.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway') THEN
    GRANT ALL ON skynet.alert_investigations TO gateway;
  END IF;
END
$$;

-- Migration 158 (up): incident workflow — roles, lifecycle, auto timeline (issue #645).
--
-- Extends skynet.incidents with incident-command roles (commander / comms_lead)
-- and an explicit declared → mitigating → resolved lifecycle, and adds
-- skynet.incident_timeline: an append-only, per-incident event log auto-captured
-- from alerts, node state, and operator actions. The timeline feeds the
-- auto-drafted postmortem (incidents.postmortem_draft) written when an incident
-- reaches 'resolved', and drives the status-page prompt flag
-- (status_page_prompted) that nudges operators to update the public status
-- page (#641) while a critical incident is open.

-- ─── skynet.incidents — roles + lifecycle columns ────────────────────────────

ALTER TABLE skynet.incidents
  ADD COLUMN IF NOT EXISTS commander            VARCHAR(100),
  ADD COLUMN IF NOT EXISTS comms_lead           VARCHAR(100),
  ADD COLUMN IF NOT EXISTS lifecycle            VARCHAR(20) NOT NULL DEFAULT 'declared',
  ADD COLUMN IF NOT EXISTS declared_at          TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS mitigating_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS postmortem_draft     TEXT,
  ADD COLUMN IF NOT EXISTS status_page_prompted BOOLEAN NOT NULL DEFAULT FALSE;

-- Backfill before adding the CHECK constraint: rows already resolved move to
-- the 'resolved' lifecycle stage, everything else stays 'declared'.
UPDATE skynet.incidents
  SET declared_at = COALESCE(first_seen, detected_at, NOW())
  WHERE declared_at IS NULL;

UPDATE skynet.incidents
  SET lifecycle = 'resolved'
  WHERE status = 'resolved' AND resolved_at IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'incidents_lifecycle_check'
  ) THEN
    ALTER TABLE skynet.incidents
      ADD CONSTRAINT incidents_lifecycle_check
      CHECK (lifecycle IN ('declared', 'mitigating', 'resolved'));
  END IF;
END $$;

-- ─── skynet.incident_timeline — append-only per-incident event log ──────────

CREATE TABLE IF NOT EXISTS skynet.incident_timeline (
  id BIGSERIAL PRIMARY KEY,
  incident_id BIGINT NOT NULL REFERENCES skynet.incidents(id) ON DELETE CASCADE,
  event_type VARCHAR(30) NOT NULL
    CHECK (event_type IN (
      'declared',          -- incident declared (auto-detected or manual)
      'lifecycle',         -- declared → mitigating → resolved transition
      'role',              -- commander / comms_lead assignment
      'alert',             -- auto-captured from skynet.alerts
      'node_state',        -- auto-captured node status snapshot
      'note',              -- manual operator note
      'status_page_prompt',-- operator prompted to update the status page
      'postmortem'         -- postmortem draft generated
    )),
  message TEXT NOT NULL,
  actor VARCHAR(100) NOT NULL DEFAULT 'system',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_incident_timeline_incident_time
  ON skynet.incident_timeline (incident_id, occurred_at);

-- Idempotent alert capture: at most one timeline row per (incident, alert).
-- Paired with INSERT ... ON CONFLICT DO NOTHING in lib/incident-workflow.ts.
CREATE UNIQUE INDEX IF NOT EXISTS idx_incident_timeline_alert_dedup
  ON skynet.incident_timeline (incident_id, (metadata->>'alert_id'))
  WHERE metadata ? 'alert_id';

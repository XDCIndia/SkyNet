-- Migration 169 (up): live AI stakeholder summaries during incidents (issue #748).
--
-- Builds on the incident workflow (#645, migration 158): every lifecycle
-- state change (declared → mitigating → resolved) auto-drafts a stakeholder
-- summary from the incident row + its timeline. Operators edit the draft,
-- then publish it in one click to the public status page and/or Telegram.
--
--   1. skynet.incident_summaries — one row per generated draft. `content`
--      is operator-editable while status = 'draft' (`edited` flags manual
--      changes); publishing stamps status/published_at/published_channels.
--   2. skynet.status_page_updates — the public surface: published summaries
--      land here and are rendered on /status (app/status/page.tsx).
--   3. Extends the incident_timeline event_type CHECK with 'summary' so
--      draft generation / edits / publishes are auditable in the timeline.

-- ─── skynet.incident_summaries ───────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS skynet.incident_summaries (
  id BIGSERIAL PRIMARY KEY,
  incident_id BIGINT NOT NULL REFERENCES skynet.incidents(id) ON DELETE CASCADE,
  -- Tone template the draft was rendered with (lib/incident-summaries.ts).
  tone VARCHAR(20) NOT NULL DEFAULT 'public'
    CHECK (tone IN ('public', 'technical', 'executive')),
  status VARCHAR(12) NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'published')),
  -- Draft body, editable by the operator until published.
  content TEXT NOT NULL,
  -- TRUE once an operator changed the auto-generated content before publish.
  edited BOOLEAN NOT NULL DEFAULT FALSE,
  -- 'auto' = drafted on an incident state change; 'manual' = via the API.
  generated_by VARCHAR(10) NOT NULL DEFAULT 'auto'
    CHECK (generated_by IN ('auto', 'manual')),
  -- Channels this summary was published to with per-channel outcomes, e.g.
  -- {"status_page": "published", "telegram": "sent" | "skipped" | "failed"}.
  published_channels JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by VARCHAR(100) NOT NULL DEFAULT 'system',
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_incident_summaries_incident
  ON skynet.incident_summaries (incident_id, created_at DESC);

-- ─── skynet.status_page_updates ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS skynet.status_page_updates (
  id BIGSERIAL PRIMARY KEY,
  -- Kept when the incident/summary rows are deleted (SET NULL): the public
  -- record of what was communicated should outlive internal cleanup.
  incident_id BIGINT REFERENCES skynet.incidents(id) ON DELETE SET NULL,
  summary_id BIGINT REFERENCES skynet.incident_summaries(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  published_by VARCHAR(100) NOT NULL DEFAULT 'system',
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_status_page_updates_published_at
  ON skynet.status_page_updates (published_at DESC);

-- ─── incident_timeline: allow 'summary' events ───────────────────────────────

ALTER TABLE skynet.incident_timeline
  DROP CONSTRAINT IF EXISTS incident_timeline_event_type_check;

ALTER TABLE skynet.incident_timeline
  ADD CONSTRAINT incident_timeline_event_type_check
  CHECK (event_type IN (
    'declared',          -- incident declared (auto-detected or manual)
    'lifecycle',         -- declared → mitigating → resolved transition
    'role',              -- commander / comms_lead assignment
    'alert',             -- auto-captured from skynet.alerts
    'node_state',        -- auto-captured node status snapshot
    'note',              -- manual operator note
    'status_page_prompt',-- operator prompted to update the status page
    'postmortem',        -- postmortem draft generated
    'summary'            -- stakeholder summary drafted / edited / published (#748)
  ));

-- Grant permissions to the gateway role if it exists.
-- The role is present in production but not in local dev — skip silently if missing.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway') THEN
    GRANT ALL ON skynet.incident_summaries TO gateway;
    GRANT ALL ON skynet.status_page_updates TO gateway;
  END IF;
END
$$;

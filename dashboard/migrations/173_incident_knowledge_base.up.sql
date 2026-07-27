-- Migration 172 (up): operational memory — incident knowledge base (issue #752).
--
-- Builds on the incident workflow (#645, migration 158) and postmortems: when
-- an incident's lifecycle reaches 'resolved', a knowledge entry is distilled
-- from the incident row + timeline (lib/incident-knowledge-base.ts) so AI
-- agents (alert investigation #746, runbook engine #751) can query past
-- incidents for context during new ones. Operators can also add and refine
-- entries manually.
--
--   skynet.incident_knowledge — one row per lesson learned. Auto entries are
--   keyed 1:1 to their incident (partial unique index); manual entries carry
--   incident_id NULL. A generated tsvector column + GIN index back the
--   full-text search used by the query API.

CREATE TABLE IF NOT EXISTS skynet.incident_knowledge (
  id BIGSERIAL PRIMARY KEY,
  -- Auto-captured entries link back to the source incident; SET NULL keeps
  -- the lesson when retention purges old incident rows.
  incident_id BIGINT REFERENCES skynet.incidents(id) ON DELETE SET NULL,
  incident_type VARCHAR(50) NOT NULL,          -- sync_stall | peer_drop | ...
  severity VARCHAR(10) NOT NULL CHECK (severity IN ('critical','warning','info')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,                       -- what happened
  root_cause TEXT,                             -- why; NULL until refined (auto entries rarely know)
  resolution TEXT NOT NULL,                    -- what resolved it
  tags TEXT[] NOT NULL DEFAULT '{}',
  occurrences INT NOT NULL DEFAULT 1,          -- recurrence count at capture time
  time_to_resolve_seconds INT,                 -- declared/first_seen → resolved
  node_name VARCHAR(100),
  source VARCHAR(10) NOT NULL DEFAULT 'auto' CHECK (source IN ('auto','manual')),
  -- Full-text index over the human-readable fields; maintained by Postgres.
  search tsvector GENERATED ALWAYS AS (
    to_tsvector('english',
      coalesce(title, '') || ' ' ||
      coalesce(summary, '') || ' ' ||
      coalesce(root_cause, '') || ' ' ||
      coalesce(resolution, '') || ' ' ||
      coalesce(incident_type, ''))
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One auto entry per incident (re-resolutions update in place); manual
-- entries (incident_id NULL) are exempt from the uniqueness rule.
CREATE UNIQUE INDEX IF NOT EXISTS idx_incident_knowledge_incident
  ON skynet.incident_knowledge (incident_id) WHERE incident_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_incident_knowledge_search
  ON skynet.incident_knowledge USING GIN (search);

CREATE INDEX IF NOT EXISTS idx_incident_knowledge_tags
  ON skynet.incident_knowledge USING GIN (tags);

CREATE INDEX IF NOT EXISTS idx_incident_knowledge_type
  ON skynet.incident_knowledge (incident_type, updated_at DESC);

-- Grant permissions to the gateway role if it exists.
-- The role is present in production but not in local dev — skip silently if missing.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway') THEN
    GRANT ALL ON skynet.incident_knowledge TO gateway;
  END IF;
END
$$;

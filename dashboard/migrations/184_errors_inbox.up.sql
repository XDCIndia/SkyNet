-- Issue #692: Errors inbox with fingerprinted grouping + dashboard RUM.
--
-- skynet.error_groups holds one row per error fingerprint (see
-- lib/error-inbox.ts — normalized message + top app stack frame + page path,
-- SHA-256). Individual occurrences land in skynet.error_events and bump the
-- group's event_count / last_seen_at; a new event on a resolved group
-- re-opens it (regression), ignored groups stay ignored.
--
-- skynet.rum_events persists the web-vitals beacons the dashboard client
-- already ships to POST /api/v1/rum (#141) — until now they were only
-- logged. GET /api/v1/rum aggregates percentiles per page + metric for the
-- /errors dashboard panel.
CREATE TABLE IF NOT EXISTS skynet.error_groups (
  id            BIGSERIAL PRIMARY KEY,
  fingerprint   TEXT NOT NULL,
  title         TEXT NOT NULL,              -- first line of the sample message
  message       TEXT NOT NULL,              -- sample (most recent) message
  culprit       TEXT,                       -- top app stack frame, when known
  level         TEXT NOT NULL DEFAULT 'error'
                CHECK (level IN ('fatal', 'error', 'warning', 'info')),
  source        TEXT NOT NULL DEFAULT 'dashboard-rum',
  status        TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'resolved', 'ignored')),
  event_count   INTEGER NOT NULL DEFAULT 0,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One group per fingerprint.
CREATE UNIQUE INDEX IF NOT EXISTS idx_error_groups_fingerprint
  ON skynet.error_groups (fingerprint);

-- The inbox lists open groups, most recently seen first.
CREATE INDEX IF NOT EXISTS idx_error_groups_status_seen
  ON skynet.error_groups (status, last_seen_at DESC);

COMMENT ON TABLE skynet.error_groups IS 'Issue #692: error groups keyed by fingerprint (normalized message + top stack frame + page path); status open/resolved/ignored, regressions re-open resolved groups';

CREATE TABLE IF NOT EXISTS skynet.error_events (
  id           BIGSERIAL PRIMARY KEY,
  group_id     BIGINT NOT NULL REFERENCES skynet.error_groups(id) ON DELETE CASCADE,
  fingerprint  TEXT NOT NULL,
  level        TEXT NOT NULL DEFAULT 'error'
               CHECK (level IN ('fatal', 'error', 'warning', 'info')),
  message      TEXT NOT NULL,
  stack        TEXT,
  url          TEXT,
  release      TEXT,
  environment  TEXT,
  context      JSONB NOT NULL DEFAULT '{}',
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Group detail reads the newest events first.
CREATE INDEX IF NOT EXISTS idx_error_events_group
  ON skynet.error_events (group_id, occurred_at DESC);

COMMENT ON TABLE skynet.error_events IS 'Issue #692: individual error occurrences rolled up into skynet.error_groups by fingerprint';

CREATE TABLE IF NOT EXISTS skynet.rum_events (
  id          BIGSERIAL PRIMARY KEY,
  page        TEXT NOT NULL DEFAULT '/',
  metric      TEXT NOT NULL
              CHECK (metric IN ('CLS', 'FCP', 'FID', 'INP', 'LCP', 'TTFB')),
  value       DOUBLE PRECISION NOT NULL,
  rating      TEXT
              CHECK (rating IN ('good', 'needs-improvement', 'poor')),
  navigation_type TEXT,
  metric_id   TEXT,                          -- web-vitals attribution id
  session_id  TEXT,
  user_agent  TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The RUM panel aggregates per page + metric over a recent time window.
CREATE INDEX IF NOT EXISTS idx_rum_events_page_metric
  ON skynet.rum_events (page, metric, occurred_at DESC);

COMMENT ON TABLE skynet.rum_events IS 'Issue #692: persisted web-vitals RUM beacons (CLS/FCP/FID/INP/LCP/TTFB) from the dashboard client';

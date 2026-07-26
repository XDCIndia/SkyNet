-- Migration 152 (up): event annotations (change markers) for metric charts (issue #693).
--
-- Operators need to correlate metric shifts with what changed: client
-- releases, protocol upgrades, config changes, auto-remediation runs, and
-- incidents. This table stores one timestamped annotation per event;
-- /api/v1/annotations serves them to the dashboard, which renders vertical
-- markers on the time-series charts.

CREATE TABLE IF NOT EXISTS skynet.event_annotations (
  id SERIAL PRIMARY KEY,
  network VARCHAR(20) NOT NULL DEFAULT 'mainnet',
  annotation_type VARCHAR(30) NOT NULL
    CHECK (annotation_type IN ('release','upgrade','config_change','auto_remediation','incident')),
  title VARCHAR(200) NOT NULL,
  description TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  source VARCHAR(50) NOT NULL DEFAULT 'manual',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_event_annotations_time
  ON skynet.event_annotations(network, occurred_at);

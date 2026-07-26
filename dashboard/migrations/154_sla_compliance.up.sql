-- Migration 154 (up): SLA & Compliance Reporting Suite (#435).
--
-- Three tables:
--   skynet.sla_definitions — operator-defined service level objectives:
--     a metric (availability / sync_percent / rpc_latency_ms / peer_count)
--     observed on skynet.node_metrics, a comparator + threshold classifying
--     each sample as passing/failing, a target attainment percentage over a
--     rolling window, and an optional report schedule. node_id NULL means
--     fleet-wide (samples from all nodes).
--   skynet.sla_breaches — one row per failing evaluation window, deduped by
--     (sla_id, window_end); rows are resolved when a later window is back in
--     compliance. lib/sla.ts raises/resolves a deduped skynet.alerts row
--     (fingerprint sla-breach-<id>) alongside.
--   skynet.sla_reports — generated report summaries (ad-hoc or scheduled
--     daily/weekly/monthly). sla_id NULL marks a consolidated fleet report
--     covering every enabled definition. The summary JSONB is the source for
--     the white-label CSV/PDF exports served by /api/v1/sla[...]/report.

CREATE TABLE IF NOT EXISTS skynet.sla_definitions (
  id               BIGSERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  description      TEXT,
  node_id          UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  metric           TEXT NOT NULL CHECK (metric IN ('availability', 'sync_percent', 'rpc_latency_ms', 'peer_count')),
  comparator       TEXT NOT NULL CHECK (comparator IN ('gte', 'lte')),
  threshold        DOUBLE PRECISION NOT NULL,
  target_percent   REAL NOT NULL CHECK (target_percent > 0 AND target_percent <= 100),
  window_seconds   INTEGER NOT NULL CHECK (window_seconds >= 3600 AND window_seconds <= 7776000),
  report_schedule  TEXT NOT NULL DEFAULT 'none' CHECK (report_schedule IN ('none', 'daily', 'weekly', 'monthly')),
  enabled          BOOLEAN NOT NULL DEFAULT TRUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One SLA per name keeps operator tooling and the UI unambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS idx_sla_definitions_name
  ON skynet.sla_definitions (name);

COMMENT ON TABLE skynet.sla_definitions IS 'Custom SLA definitions (#435); node_id NULL = fleet-wide, evaluated against skynet.node_metrics by /api/cron/sla-check';

CREATE TABLE IF NOT EXISTS skynet.sla_breaches (
  id               BIGSERIAL PRIMARY KEY,
  sla_id           BIGINT NOT NULL REFERENCES skynet.sla_definitions(id) ON DELETE CASCADE,
  window_start     TIMESTAMPTZ NOT NULL,
  window_end       TIMESTAMPTZ NOT NULL,
  target_percent   REAL NOT NULL,
  attained_percent REAL NOT NULL,
  sample_count     INTEGER NOT NULL,
  passing_count    INTEGER NOT NULL,
  status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  detected_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at      TIMESTAMPTZ,
  CONSTRAINT sla_breaches_unique UNIQUE (sla_id, window_end)
);

CREATE INDEX IF NOT EXISTS idx_sla_breaches_sla_status
  ON skynet.sla_breaches (sla_id, status);

COMMENT ON TABLE skynet.sla_breaches IS 'SLA breach history (#435); one row per failing evaluation window, resolved on recovery';

CREATE TABLE IF NOT EXISTS skynet.sla_reports (
  id               BIGSERIAL PRIMARY KEY,
  sla_id           BIGINT REFERENCES skynet.sla_definitions(id) ON DELETE CASCADE,
  schedule         TEXT NOT NULL DEFAULT 'ad_hoc' CHECK (schedule IN ('ad_hoc', 'daily', 'weekly', 'monthly')),
  period_start     TIMESTAMPTZ NOT NULL,
  period_end       TIMESTAMPTZ NOT NULL,
  attained_percent REAL,
  breach_count     INTEGER NOT NULL DEFAULT 0,
  summary          JSONB NOT NULL,
  generated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sla_reports_sla_period
  ON skynet.sla_reports (sla_id, period_end DESC);

COMMENT ON TABLE skynet.sla_reports IS 'Generated SLA/compliance report summaries (#435); sla_id NULL = consolidated fleet report, rendered to CSV/PDF on export';

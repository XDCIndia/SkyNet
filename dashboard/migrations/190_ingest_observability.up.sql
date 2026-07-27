-- Migration 187 (up): Ingestion-pipeline latency tracing + metric-ingest
-- audit (Issue #685)
--
-- skynet.ingest_traces — sampled/slow/error traces of the hot ethstats
-- ingest path (receive → parse → validate → DB persist → WS broadcast),
-- written by ethstats-server.ts via lib/ingest-tracing.ts. The spans JSONB
-- column holds the per-stage waterfall rendered by /network/ingest.
--
--   trace_id    — 32-hex OTel-style trace id
--   event       — ethstats event name (hello/block/stats/pending/latency/…)
--   node_name   — reporting node (node-reported input, capped at 200 chars)
--   started_at  — wall-clock receive time
--   duration_ms — end-to-end receive→persist latency
--   ok / error  — failed traces (parse failures, rejected hellos, DB errors)
--                 are always persisted regardless of the sample rate
--   spans       — [{ stage, startOffsetMs, durationMs, ok, detail? }]
--
-- skynet.ingest_audit_findings — append-only history of the data-quality
-- audit (lib/ingest-audit.ts): silent nodes, metric gaps, out-of-order
-- arrival and cardinality growth. Deduped alerts (rule_type 'ingest_audit')
-- point back at these rows.
--
-- Rollback: 187_ingest_observability.down.sql

CREATE TABLE IF NOT EXISTS skynet.ingest_traces (
  id          BIGSERIAL PRIMARY KEY,
  trace_id    TEXT         NOT NULL,
  event       VARCHAR(40)  NOT NULL,
  node_name   VARCHAR(200),
  chain_id    INTEGER,
  started_at  TIMESTAMPTZ  NOT NULL,
  duration_ms INTEGER      NOT NULL,
  ok          BOOLEAN      NOT NULL DEFAULT true,
  error       TEXT,
  spans       JSONB        NOT NULL DEFAULT '[]',
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ingest_traces_duration_check CHECK (duration_ms >= 0)
);

-- Recent traces are read newest-first; per-node drill-down for the UI.
CREATE INDEX IF NOT EXISTS idx_ingest_traces_started
  ON skynet.ingest_traces (started_at DESC);
CREATE INDEX IF NOT EXISTS idx_ingest_traces_node_started
  ON skynet.ingest_traces (node_name, started_at DESC);

COMMENT ON TABLE skynet.ingest_traces IS 'Issue #685: sampled/slow/error ingest-path traces (parse/validate/DB persist/WS broadcast spans) for the trace waterfall UI';

CREATE TABLE IF NOT EXISTS skynet.ingest_audit_findings (
  id          BIGSERIAL PRIMARY KEY,
  kind        VARCHAR(20)  NOT NULL,
  severity    VARCHAR(10)  NOT NULL,
  node_id     UUID,
  node_name   VARCHAR(200),
  title       TEXT         NOT NULL,
  detail      TEXT,
  meta        JSONB        NOT NULL DEFAULT '{}',
  detected_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ingest_audit_findings_kind_check
    CHECK (kind IN ('silent_node', 'metric_gap', 'out_of_order', 'cardinality')),
  CONSTRAINT ingest_audit_findings_severity_check
    CHECK (severity IN ('info', 'warning', 'critical'))
);

CREATE INDEX IF NOT EXISTS idx_ingest_audit_findings_detected
  ON skynet.ingest_audit_findings (detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_ingest_audit_findings_kind_detected
  ON skynet.ingest_audit_findings (kind, detected_at DESC);

COMMENT ON TABLE skynet.ingest_audit_findings IS 'Issue #685: metric-ingest data-quality audit findings (silent nodes, gaps, out-of-order arrival, cardinality growth)';

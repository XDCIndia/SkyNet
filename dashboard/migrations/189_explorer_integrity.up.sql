-- Issue #683: Explorer canonical-head cross-validation + indexed-data
-- integrity audit. Creates skynet.explorer_head_checks (latest
-- canonical-head comparison per explorer, upserted by name) and
-- skynet.explorer_integrity_runs (append-only audit run history). Written
-- by the ExplorerIntegrityMonitor background job
-- (lib/explorer-integrity.ts) and read by GET /api/v1/explorers/integrity.
CREATE TABLE IF NOT EXISTS skynet.explorer_head_checks (
  explorer         TEXT PRIMARY KEY,
  reference_height BIGINT,
  explorer_hash    TEXT,
  reference_hash   TEXT,
  status           TEXT NOT NULL DEFAULT 'unknown',
  latency_ms       INTEGER,
  checked_at       TIMESTAMPTZ,
  last_error       TEXT,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE skynet.explorer_head_checks IS 'Canonical-head cross-validation state of public XDC explorers vs SkyNet reference RPC; polled by the ExplorerIntegrityMonitor job (#683)';

CREATE TABLE IF NOT EXISTS skynet.explorer_integrity_runs (
  id          BIGSERIAL PRIMARY KEY,
  explorer    TEXT NOT NULL,
  window_from BIGINT,
  window_to   BIGINT,
  sampled     INTEGER NOT NULL DEFAULT 0,
  mismatches  INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'skipped',
  details     JSONB,
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_explorer_integrity_runs_explorer_time
  ON skynet.explorer_integrity_runs (explorer, checked_at DESC);

COMMENT ON TABLE skynet.explorer_integrity_runs IS 'Indexed-data integrity audit runs: deterministic block samples re-fetched from explorer and reference RPC and compared (#683)';

-- Issue #732: Ingestion dedup / idempotency keys + per-tenant cardinality limits
-- Creates skynet.ingestion_idempotency, the durable record of idempotency keys
-- seen by the telemetry ingestion endpoints (POST /api/v2/telemetry/push).
--
-- Why durable: retries after network partitions and HA dual-writes (#666
-- store-and-forward, #634 remote-write) re-deliver the same sample after the
-- receiving process may have restarted — in-memory dedup cannot span that.
-- The ingestion route INSERTs ON CONFLICT DO NOTHING; a conflict means the
-- sample was already stored, so the duplicate is acknowledged without a
-- second write (exactly-once storage for a given key).
--
-- Keys are either client-supplied (Idempotency-Key header) or derived from a
-- hash of node + metric payload + time window (see lib/ingestion-guard.ts).
-- delivery_count / last_seen track how often a key was re-delivered, for
-- duplicate-rate observability. Rows are retention-cleaned by first_seen.
CREATE TABLE IF NOT EXISTS skynet.ingestion_idempotency (
  idempotency_key TEXT PRIMARY KEY,
  key_fingerprint TEXT NOT NULL,
  node_id         TEXT NOT NULL,
  first_seen      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivery_count  INTEGER NOT NULL DEFAULT 1
);

-- Per-tenant duplicate-rate lookups (usage endpoint / ops queries).
CREATE INDEX IF NOT EXISTS idx_ingestion_idempotency_key_fingerprint
  ON skynet.ingestion_idempotency (key_fingerprint);

-- Retention sweeps: keys only need to live longer than the longest plausible
-- retry horizon (days, not months).
CREATE INDEX IF NOT EXISTS idx_ingestion_idempotency_first_seen
  ON skynet.ingestion_idempotency (first_seen);

COMMENT ON TABLE skynet.ingestion_idempotency IS 'Idempotency keys seen by telemetry ingestion (#732); INSERT ON CONFLICT DO NOTHING collapses retried/dual-written samples to one stored row';

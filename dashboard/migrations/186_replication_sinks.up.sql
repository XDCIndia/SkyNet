-- Migration 182 (up): data replication sinks + bulk historical exports
--
-- Issue #697: let operators and researchers stream or bulk-export SkyNet's
-- node-health and consensus history to external systems (Goldsky Mirror /
-- Subsquid-style).
--
--   skynet.replication_sinks — one row per configured sink (S3-compatible or
--     Postgres). `config` holds the type-specific connection settings
--     (S3: bucket/region/prefix/endpoint/accessKeyId/secretAccessKey;
--     Postgres: connectionString/table). Secrets inside config are masked in
--     every API read. `checkpoints` is a per-dataset high-water mark
--     ({ "network_health": "<iso>", ... }) used by the relay to tail source
--     tables without re-delivering rows; a sink with no checkpoint starts a
--     live tail from "now" (history goes out via bulk exports).
--
--   skynet.export_snapshots — one row per generated daily bulk export
--     (CSV of one dataset for one UTC day). The file itself lives on local
--     disk under EXPORTS_DIR and is mirrored to active S3 sinks; this table
--     is the metadata/index behind the download endpoint.

CREATE TABLE IF NOT EXISTS skynet.replication_sinks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(100) NOT NULL,
  -- Sink technology. Kafka is intentionally not offered yet — the sink
  -- abstraction leaves room for it (see lib/replication-sinks.ts).
  type VARCHAR(20) NOT NULL CHECK (type IN ('s3', 'postgres')),
  -- Type-specific settings (see header comment). Validated at write time by
  -- lib/replication-sinks.ts assertSinkConfigValid().
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Datasets this sink streams: subset of ('network_health', 'consensus_health').
  datasets TEXT[] NOT NULL DEFAULT '{network_health,consensus_health}',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  -- Per-dataset delivery high-water marks: { dataset: last delivered source ts }.
  checkpoints JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Delivery health, updated by the relay. consecutive_failures drives the
  -- deduped "replication sink failing" alert (fingerprint
  -- replication-sink-<id>) which auto-resolves on the next success.
  last_success_at TIMESTAMPTZ,
  last_error TEXT,
  consecutive_failures INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Relay lookup: active sinks to evaluate each cycle.
CREATE INDEX IF NOT EXISTS idx_replication_sinks_active
  ON skynet.replication_sinks (is_active)
  WHERE is_active;

COMMENT ON TABLE skynet.replication_sinks IS 'Issue #697: external replication targets (S3/Postgres) for node-health and consensus-history streams';

CREATE TABLE IF NOT EXISTS skynet.export_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- One of the exportable datasets (network_health / consensus_health).
  dataset VARCHAR(50) NOT NULL,
  -- UTC day covered by the export.
  snapshot_date DATE NOT NULL,
  -- File format. Only 'csv' today; Parquet can be added without a schema
  -- change (new format value, new file).
  format VARCHAR(10) NOT NULL DEFAULT 'csv',
  row_count INT NOT NULL DEFAULT 0,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  sha256 VARCHAR(64) NOT NULL,
  -- Where the bytes live: 'local' (EXPORTS_DIR on the dashboard host).
  storage VARCHAR(10) NOT NULL DEFAULT 'local',
  -- Absolute path of the local file. Never exposed by the API (downloads go
  -- through /api/v1/exports/snapshots/{id} with a path-traversal guard).
  path TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (dataset, snapshot_date, format)
);

COMMENT ON TABLE skynet.export_snapshots IS 'Issue #697: metadata index of generated daily CSV bulk exports (files on local disk, mirrored to S3 sinks)';

-- Grant permissions to the gateway role if it exists.
-- The role is present in production but not in local dev — skip silently if missing.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway') THEN
    GRANT ALL ON skynet.replication_sinks TO gateway;
    GRANT ALL ON skynet.export_snapshots TO gateway;
  END IF;
END
$$;

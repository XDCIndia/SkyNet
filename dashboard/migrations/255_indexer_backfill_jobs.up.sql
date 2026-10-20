-- 255: operator-triggered historical backfill jobs for the chain indexer (#1143).
-- `cursor` is the last block already indexed (from_block - 1 until the first slice lands).
CREATE TABLE IF NOT EXISTS skynet.indexer_backfill_jobs (
  id          BIGSERIAL PRIMARY KEY,
  chain_id    INTEGER NOT NULL,
  from_block  BIGINT NOT NULL,
  to_block    BIGINT NOT NULL,
  cursor      BIGINT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'queued'
              CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (from_block >= 0 AND from_block <= to_block)
);

CREATE INDEX IF NOT EXISTS idx_indexer_backfill_jobs_status
  ON skynet.indexer_backfill_jobs (status, id);

-- 305: PQC badge check history (#1270). One row per check run, written at most once per chain per 10 min.
CREATE TABLE IF NOT EXISTS skynet.pqc_badge_checks (
  id BIGSERIAL PRIMARY KEY,
  chain_id BIGINT NOT NULL,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  block_from BIGINT,
  block_to BIGINT,
  badge TEXT NOT NULL,
  verification TEXT NOT NULL CHECK (verification IN ('verified', 'declared')),
  results JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_pqc_badge_checks_chain_time ON skynet.pqc_badge_checks (chain_id, checked_at DESC);

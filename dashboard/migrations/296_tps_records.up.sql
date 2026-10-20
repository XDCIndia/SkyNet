-- #1206: per-chain persisted TPS records — max single-block and rolling window peaks.
-- kind: 'block' = single-block rate, 'window30' = rolling 30-block, 'window150' = rolling 150-block.
CREATE TABLE IF NOT EXISTS skynet.tps_records (
  chain_id   INTEGER     NOT NULL,
  kind       TEXT        NOT NULL CHECK (kind IN ('block', 'window30', 'window150')),
  tps        FLOAT       NOT NULL,
  block_from BIGINT      NOT NULL,
  block_to   BIGINT      NOT NULL,
  tx_count   BIGINT      NOT NULL,
  seconds    FLOAT       NOT NULL,
  block_ts   TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain_id, kind)
);

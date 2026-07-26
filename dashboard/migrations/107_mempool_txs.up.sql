-- Migration 107 (up): mempool transaction lifecycle tracking (#492).
--
-- skynet.mempool_txs tracks individual transactions observed in node txpools
-- across collector samples. Lifecycle: pending -> stuck | mined | dropped.
-- Populated by lib/mempool.ts (sampleMempool), driven by the cron route
-- app/api/cron/mempool. All statements are idempotent (IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS skynet.mempool_txs (
  id                BIGSERIAL PRIMARY KEY,
  tx_hash           TEXT        NOT NULL,
  chain_id          INTEGER     NOT NULL DEFAULT 50,
  from_addr         TEXT,
  nonce             BIGINT,
  gas_price_wei     NUMERIC(78, 0),
  status            TEXT        NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'stuck', 'mined', 'dropped')),
  seen_count        INTEGER     NOT NULL DEFAULT 1,
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  included_block    BIGINT,
  status_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tx_hash, chain_id)
);

-- Open-set lookups per sample (status IN ('pending','stuck') per chain).
CREATE INDEX IF NOT EXISTS idx_mempool_txs_open
  ON skynet.mempool_txs (chain_id, status);

-- Retention sweep + "recent outcomes" API queries.
CREATE INDEX IF NOT EXISTS idx_mempool_txs_status_updated
  ON skynet.mempool_txs (status_updated_at);

COMMENT ON TABLE skynet.mempool_txs IS
'Mempool tx lifecycle (#492): txs sampled from txpool_content transition
 pending -> stuck (long-lived in pool) | mined (receipt found) | dropped
 (vanished without inclusion). Terminal rows are purged after 7 days.';

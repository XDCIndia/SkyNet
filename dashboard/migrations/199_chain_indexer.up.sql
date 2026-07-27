-- Issue #679: XDC chain-data indexer with decoded event/log APIs.
-- Creates the storage the ChainIndexer background job
-- (lib/chain-indexer.ts) writes and the /api/v1/chain/* routes read:
--   chain_indexer_state     — per-chain cursor + lag/health (upserted by chain_id)
--   chain_indexer_contracts — registry of contracts whose logs are decoded,
--                             seeded with the XDC masternode validator
--                             contract and Wrapped XDC (WXDC) on mainnet
--   chain_blocks            — canonical blocks (reorg-rewound by the indexer)
--   chain_transactions      — transactions belonging to indexed blocks
--   chain_logs              — logs emitted by registered contracts, with the
--                             ABI-decoded payload when topic0 matches a
--                             registered event signature
CREATE TABLE IF NOT EXISTS skynet.chain_indexer_state (
  chain_id             INTEGER PRIMARY KEY,
  last_indexed_block   BIGINT NOT NULL DEFAULT -1,
  last_indexed_hash    TEXT,
  chain_tip            BIGINT,
  status               TEXT NOT NULL DEFAULT 'idle',
  last_error           TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_run_at          TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE skynet.chain_indexer_state IS 'Per-chain indexer cursor, chain tip and health; written by the ChainIndexer job, read by /api/v1/chain/indexer/status (#679)';

CREATE TABLE IF NOT EXISTS skynet.chain_indexer_contracts (
  id         SERIAL PRIMARY KEY,
  chain_id   INTEGER NOT NULL,
  address    TEXT NOT NULL,
  name       TEXT NOT NULL,
  events     JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active  BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chain_id, address)
);

COMMENT ON TABLE skynet.chain_indexer_contracts IS 'Contracts whose logs the chain indexer stores and ABI-decodes; events is a JSONB array of {name, signature, inputs:[{name,type,indexed}]} (#679)';

CREATE TABLE IF NOT EXISTS skynet.chain_blocks (
  chain_id    INTEGER NOT NULL,
  number      BIGINT NOT NULL,
  hash        TEXT NOT NULL,
  parent_hash TEXT NOT NULL,
  timestamp   TIMESTAMPTZ,
  miner       TEXT,
  tx_count    INTEGER NOT NULL DEFAULT 0,
  gas_used    NUMERIC(78, 0),
  indexed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain_id, number)
);

CREATE INDEX IF NOT EXISTS idx_chain_blocks_hash
  ON skynet.chain_blocks (chain_id, hash);

COMMENT ON TABLE skynet.chain_blocks IS 'Canonical XDC blocks indexed by the ChainIndexer job; rows above a reorg fork point are deleted and re-indexed (#679)';

CREATE TABLE IF NOT EXISTS skynet.chain_transactions (
  chain_id     INTEGER NOT NULL,
  hash         TEXT NOT NULL,
  block_number BIGINT NOT NULL,
  from_address TEXT,
  to_address   TEXT,
  value        NUMERIC(78, 0),
  gas          NUMERIC(78, 0),
  method_id    TEXT,
  indexed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain_id, hash)
);

CREATE INDEX IF NOT EXISTS idx_chain_transactions_block
  ON skynet.chain_transactions (chain_id, block_number);

COMMENT ON TABLE skynet.chain_transactions IS 'Transactions of indexed canonical blocks; value in wei, method_id the 4-byte selector (#679)';

CREATE TABLE IF NOT EXISTS skynet.chain_logs (
  chain_id     INTEGER NOT NULL,
  tx_hash      TEXT NOT NULL,
  log_index    INTEGER NOT NULL,
  block_number BIGINT NOT NULL,
  address      TEXT NOT NULL,
  topic0       TEXT,
  topic1       TEXT,
  topic2       TEXT,
  topic3       TEXT,
  data         TEXT,
  event_name   TEXT,
  decoded      JSONB,
  indexed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain_id, tx_hash, log_index)
);

CREATE INDEX IF NOT EXISTS idx_chain_logs_address_block
  ON skynet.chain_logs (chain_id, address, block_number DESC);

CREATE INDEX IF NOT EXISTS idx_chain_logs_event
  ON skynet.chain_logs (chain_id, event_name, block_number DESC);

COMMENT ON TABLE skynet.chain_logs IS 'Logs emitted by registered contracts; event_name/decoded are populated when topic0 matches a registered ABI event signature (#679)';

-- Core contract registry (chain 50 = XDC mainnet):
--   1. XDC masternode validator contract (XDCValidator) at 0x…0088
--   2. Wrapped XDC (WXDC) ERC-20
INSERT INTO skynet.chain_indexer_contracts (chain_id, address, name, events)
VALUES
  (
    50,
    '0x0000000000000000000000000000000000000088',
    'XDCValidator (masternodes)',
    '[
      {"name":"Propose","signature":"Propose(address,uint256)","inputs":[
        {"name":"_candidate","type":"address","indexed":false},
        {"name":"_cap","type":"uint256","indexed":false}]},
      {"name":"Vote","signature":"Vote(address,address,uint256)","inputs":[
        {"name":"_voter","type":"address","indexed":false},
        {"name":"_candidate","type":"address","indexed":false},
        {"name":"_cap","type":"uint256","indexed":false}]},
      {"name":"Unvote","signature":"Unvote(address,address,uint256)","inputs":[
        {"name":"_voter","type":"address","indexed":false},
        {"name":"_candidate","type":"address","indexed":false},
        {"name":"_cap","type":"uint256","indexed":false}]},
      {"name":"Resign","signature":"Resign(address,address)","inputs":[
        {"name":"_owner","type":"address","indexed":false},
        {"name":"_candidate","type":"address","indexed":false}]}
    ]'::jsonb
  ),
  (
    50,
    '0x951857744785e80e2de051c32ee7b25f9c458c42',
    'Wrapped XDC (WXDC)',
    '[
      {"name":"Transfer","signature":"Transfer(address,address,uint256)","inputs":[
        {"name":"from","type":"address","indexed":true},
        {"name":"to","type":"address","indexed":true},
        {"name":"value","type":"uint256","indexed":false}]},
      {"name":"Approval","signature":"Approval(address,address,uint256)","inputs":[
        {"name":"owner","type":"address","indexed":true},
        {"name":"spender","type":"address","indexed":true},
        {"name":"value","type":"uint256","indexed":false}]},
      {"name":"Deposit","signature":"Deposit(address,uint256)","inputs":[
        {"name":"dst","type":"address","indexed":true},
        {"name":"wad","type":"uint256","indexed":false}]},
      {"name":"Withdrawal","signature":"Withdrawal(address,uint256)","inputs":[
        {"name":"src","type":"address","indexed":true},
        {"name":"wad","type":"uint256","indexed":false}]}
    ]'::jsonb
  )
ON CONFLICT (chain_id, address) DO NOTHING;

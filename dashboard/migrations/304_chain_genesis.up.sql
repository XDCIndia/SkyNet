-- 304: genesis config per chain, uploaded by an admin (#1266). The network-upgrades
-- page and /api/v1/stats/forks derive the fork schedule of any chain id from it
-- (lib/genesis-schedule.ts). Only the genesis `config` object is stored (never the
-- alloc, which can be large). Built-in schedules in lib/network-upgrades.ts win.
CREATE TABLE IF NOT EXISTS skynet.chain_genesis (
  chain_id    INTEGER     PRIMARY KEY CHECK (chain_id > 0),
  label       TEXT        NOT NULL,
  config      JSONB       NOT NULL,
  uploaded_by TEXT,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

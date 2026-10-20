-- #1192 G1: make skynet.masternode_snapshots multi-chain.
-- The table is small (a few thousand rows, one row per candidate per epoch), so the
-- backfill is a single bounded UPDATE. Every pre-existing row came from the chain-50
-- Validator-contract collector.
ALTER TABLE skynet.masternode_snapshots ADD COLUMN IF NOT EXISTS chain_id INTEGER;
UPDATE skynet.masternode_snapshots SET chain_id = 50 WHERE chain_id IS NULL;
ALTER TABLE skynet.masternode_snapshots ALTER COLUMN chain_id SET DEFAULT 50;
ALTER TABLE skynet.masternode_snapshots ALTER COLUMN chain_id SET NOT NULL;

-- (address, epoch) is no longer unique across chains: key it per chain.
ALTER TABLE skynet.masternode_snapshots DROP CONSTRAINT IF EXISTS masternode_snapshots_address_epoch_key;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'masternode_snapshots_chain_address_epoch_key'
  ) THEN
    ALTER TABLE skynet.masternode_snapshots
      ADD CONSTRAINT masternode_snapshots_chain_address_epoch_key UNIQUE (chain_id, address, epoch);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_masternode_snapshots_chain_epoch
  ON skynet.masternode_snapshots (chain_id, epoch DESC);

DROP INDEX IF EXISTS skynet.idx_masternode_snapshots_chain_epoch;
ALTER TABLE skynet.masternode_snapshots DROP CONSTRAINT IF EXISTS masternode_snapshots_chain_address_epoch_key;
DELETE FROM skynet.masternode_snapshots WHERE chain_id <> 50;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'masternode_snapshots_address_epoch_key'
  ) THEN
    ALTER TABLE skynet.masternode_snapshots
      ADD CONSTRAINT masternode_snapshots_address_epoch_key UNIQUE (address, epoch);
  END IF;
END
$$;
ALTER TABLE skynet.masternode_snapshots DROP COLUMN IF EXISTS chain_id;

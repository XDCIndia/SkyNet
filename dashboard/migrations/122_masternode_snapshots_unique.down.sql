-- Migration 122: masternode_snapshots uniqueness
-- Down (deduped rows are not restored)
ALTER TABLE skynet.masternode_snapshots
  DROP CONSTRAINT IF EXISTS masternode_snapshots_address_epoch_key;

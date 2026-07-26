-- Migration 122: Enforce one masternode_snapshots row per (address, epoch)
-- Closes #456 (finding 3): the table had no uniqueness constraint and no later
-- migration added one (002 only added a non-unique index), so each collector
-- pass could insert duplicate snapshot rows, skewing per-epoch aggregations.
--
-- OPERATOR NOTE: step 1 dedups existing rows (keeping the most recent per
-- (address, epoch)) before the constraint is added, so the migration is safe
-- to run on a table that already contains duplicates.
--
-- Paranoia check — run first; large counts mean heavy historical duplication:
--   SELECT address, epoch, COUNT(*)
--     FROM skynet.masternode_snapshots
--    GROUP BY 1, 2
--   HAVING COUNT(*) > 1;

-- 1. Dedup: keep the most recent row (highest id) per (address, epoch).
--    IS NOT DISTINCT FROM treats NULL epochs as equal so NULL-epoch dupes are
--    removed too.
DELETE FROM skynet.masternode_snapshots a
USING skynet.masternode_snapshots b
WHERE a.address = b.address
  AND a.epoch IS NOT DISTINCT FROM b.epoch
  AND a.id < b.id;

-- 2. Enforce uniqueness. Rows with NULL epoch are allowed and, per SQL UNIQUE
--    semantics, are not considered duplicates of each other.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'masternode_snapshots_address_epoch_key'
  ) THEN
    ALTER TABLE skynet.masternode_snapshots
      ADD CONSTRAINT masternode_snapshots_address_epoch_key
      UNIQUE (address, epoch);
  END IF;
END
$$;

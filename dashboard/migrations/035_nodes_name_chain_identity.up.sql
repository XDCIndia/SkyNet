-- Migration 035 (up): node identity key UNIQUE(name, chain_id) (#544).
--
-- skynet.nodes had UNIQUE(name) (migration 001): one row per name GLOBALLY.
-- A node name reused across chains (mainnet 50 / apothem 51 / devnet 5151)
-- flapped a single row between chains (observed: xdclabs-v12-reth-follow
-- flapping heights 5151/34093), poisoning every downstream view; 031/032
-- papered over it with DISTINCT ON (COALESCE(chain_id,-1), name).
--
-- Safe to swap metadata-only: UNIQUE(name) is enforced today, so no
-- duplicate names can exist and no data dedupe/rewrite is needed.
--
-- NULL chain_id handling: Postgres treats NULLs as distinct, so
-- ON CONFLICT (name, chain_id) never fires for NULL-chain rows. Backfill the
-- unambiguous NULLs from network, and add a partial unique index so the
-- remaining NULL-chain rows (unmappable networks like 'resoak'/'docker')
-- still upsert conflict-free via ON CONFLICT (name) WHERE chain_id IS NULL.

-- 1. Backfill NULL chain_id from unambiguous network names.
UPDATE skynet.nodes SET chain_id = 50   WHERE chain_id IS NULL AND network = 'mainnet';
UPDATE skynet.nodes SET chain_id = 51   WHERE chain_id IS NULL AND network = 'apothem';
UPDATE skynet.nodes SET chain_id = 5151 WHERE chain_id IS NULL AND network = 'devnet';

-- 2. Swap the identity constraint.
ALTER TABLE skynet.nodes DROP CONSTRAINT nodes_name_key;
ALTER TABLE skynet.nodes
  ADD CONSTRAINT nodes_name_chain_key UNIQUE (name, chain_id);

-- 3. Partial unique index for NULL-chain rows (keeps single-row-per-name
--    semantics for chainless registrations, and gives writers a conflict
--    target: ON CONFLICT (name) WHERE chain_id IS NULL).
CREATE UNIQUE INDEX nodes_name_nullchain_key
  ON skynet.nodes (name) WHERE chain_id IS NULL;

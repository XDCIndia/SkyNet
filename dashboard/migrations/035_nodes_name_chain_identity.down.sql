-- Migration 035 (down): restore UNIQUE(name) global identity (#544).
--
-- NOTE: this fails if same-name rows on different chains were created while
-- 035 was active — dedupe those rows manually before running the down
-- migration. The chain_id backfill is intentionally not reversed.

DROP INDEX IF EXISTS skynet.nodes_name_nullchain_key;
ALTER TABLE skynet.nodes DROP CONSTRAINT IF EXISTS nodes_name_chain_key;
ALTER TABLE skynet.nodes
  ADD CONSTRAINT nodes_name_key UNIQUE (name);

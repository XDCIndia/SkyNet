-- 297: a node without an etherbase reports the zero address; that is "no
-- coinbase", not an address (ingest now drops it, lib/ethstats-ingest.ts).
-- The ethstats upsert keeps the old value when the new one is NULL, so clear
-- the zero addresses already stored. Idempotent.
UPDATE skynet.nodes
   SET coinbase = NULL
 WHERE coinbase ~* '^(0x|xdc)0{40}$';

-- #1207: clear skynet.nodes.coinbase values that were stamped from a block's
-- MINER instead of the node's own report.
--
-- Bug: lib/ethstats-ingest.ts mapBlock() mapped block.miner (the block's
-- sealer) to `coinbase`; ethstats-server merges every block event into the
-- connection's record and upsertEthstatsNode wrote coinbase AND block_hash
-- from that same merged record on every event. A row whose coinbase equals
-- the miner of its OWN reported block (skynet.stats_blocks, same chain + hash)
-- therefore carries exactly the fingerprint of that write. Nothing else is
-- touched: rows whose block is not in stats_blocks, or whose coinbase differs
-- from that block's miner, are left as they are (no guessing).
--
-- Clearing is safe: NULL renders as "—" (unmeasured). The node's next own
-- report re-fills it (ethstats hello.info.coinbase — XDC geth sends it since
-- f04781d7f, v1.17.6-xdc.9+ — or the agent heartbeat/identify).
--
-- Deploy order: apply BEFORE restarting ethstats-server with the fix. The
-- restart makes every live node re-send hello, so live rows are re-filled
-- with their own coinbase at once. Idempotent: a re-run only matches rows
-- that still carry the fingerprint.
UPDATE skynet.nodes n
   SET coinbase = NULL
 WHERE n.coinbase IS NOT NULL
   AND n.block_hash IS NOT NULL
   AND EXISTS (
         SELECT 1
           FROM skynet.stats_blocks b
          WHERE b.chain_id = n.chain_id
            AND b.hash = n.block_hash
            AND lower(b.miner) = lower(n.coinbase)
       );

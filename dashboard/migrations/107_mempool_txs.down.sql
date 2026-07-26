-- Migration 107 (down): drop mempool tx lifecycle tracking (#492).

DROP INDEX IF EXISTS skynet.idx_mempool_txs_status_updated;
DROP INDEX IF EXISTS skynet.idx_mempool_txs_open;
DROP TABLE IF EXISTS skynet.mempool_txs;

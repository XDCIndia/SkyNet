-- Reverse of 231. Drops the bootnode collection table.
--
-- Destructive: reported bootnode history is lost. GET /api/v1/network/bootnodes
-- degrades back to `available: false` (per #1041) rather than a 500.
DROP INDEX IF EXISTS skynet.idx_bootnodes_network_client_active_seen;
DROP INDEX IF EXISTS skynet.idx_bootnodes_network_active_seen;
DROP TABLE IF EXISTS skynet.bootnodes;

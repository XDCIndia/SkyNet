ALTER TABLE skynet.nodes
  DROP COLUMN IF EXISTS network,
  DROP COLUMN IF EXISTS status,
  DROP COLUMN IF EXISTS last_heartbeat,
  DROP COLUMN IF EXISTS last_seen,
  DROP COLUMN IF EXISTS block_height,
  DROP COLUMN IF EXISTS peer_count,
  DROP COLUMN IF EXISTS client_type,
  DROP COLUMN IF EXISTS ipv4,
  DROP COLUMN IF EXISTS coinbase,
  DROP COLUMN IF EXISTS docker_image,
  DROP COLUMN IF EXISTS chain_id;

DROP INDEX IF EXISTS skynet.idx_nodes_network;
DROP INDEX IF EXISTS skynet.idx_nodes_status;
DROP INDEX IF EXISTS skynet.idx_nodes_last_seen;
DROP INDEX IF EXISTS skynet.idx_nodes_last_heartbeat;

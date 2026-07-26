-- Migration 115 (up): skynet.p2p_peers — P2P network census (issue #489).
--
-- The discv4 crawler worker (skynet-p2p-crawler, dashboard/p2p-crawler-worker.ts)
-- pings XDC mainnet endpoints and records liveness here. One row per
-- (node_id, ip, udp_port); node_id is the secp256k1 public key recovered
-- from the peer's pong signature ('' until a valid pong identifies it).

CREATE TABLE IF NOT EXISTS skynet.p2p_peers (
  id BIGSERIAL PRIMARY KEY,
  node_id VARCHAR(128) NOT NULL DEFAULT '',
  enode TEXT,
  ip VARCHAR(45) NOT NULL,
  udp_port INT NOT NULL DEFAULT 0,
  tcp_port INT NOT NULL DEFAULT 0,
  client_version VARCHAR(200),
  source VARCHAR(20) NOT NULL DEFAULT 'bootnode',
  alive BOOLEAN NOT NULL DEFAULT FALSE,
  consecutive_misses INT NOT NULL DEFAULT 0,
  rtt_ms INT,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen TIMESTAMPTZ,
  last_probed TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_p2p_peers_identity
  ON skynet.p2p_peers (node_id, ip, udp_port);
CREATE INDEX IF NOT EXISTS idx_p2p_peers_alive_seen
  ON skynet.p2p_peers (alive, last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_p2p_peers_probed
  ON skynet.p2p_peers (last_probed ASC NULLS FIRST);

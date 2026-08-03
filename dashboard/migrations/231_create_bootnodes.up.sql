-- 231: create skynet.bootnodes (#1042).
--
-- No CREATE TABLE for this name exists anywhere in the repo (migration 115
-- creates the unrelated p2p_peers table); it was written straight into a
-- route handler with no backing DDL at all.
--
-- Verdict: CREATE. This is not an orphaned reader: app/api/v1/network/
-- bootnodes/route.ts POST is a real, authenticated upsert handler ("Accept
-- requests from SkyOne agents") that parses enode URLs, resolves the
-- reporting node, and INSERTs/UPDATEs rows with an
-- ON CONFLICT (enode, network) DO UPDATE clause -- not a stub. GET reads the
-- same table filtered by network/client_type/is_active/last_seen.
--
-- #1041 already made GET degrade to `available:false` on 42P01 instead of
-- a bare HTTP 500 (confirmed live 2026-08-03) -- that fallback is left in
-- place; it simply stops being hit once this migration runs. Column list,
-- ON CONFLICT target and filter predicates below are taken verbatim from
-- that route's GET/POST SQL.
CREATE TABLE IF NOT EXISTS skynet.bootnodes (
  id              BIGSERIAL PRIMARY KEY,
  enode           TEXT NOT NULL,
  network         VARCHAR(50) NOT NULL DEFAULT 'mainnet',
  client_type     VARCHAR(50),
  ip              TEXT,
  port            INT,
  source_node_id  UUID REFERENCES skynet.nodes(id) ON DELETE SET NULL,
  is_active       BOOLEAN NOT NULL DEFAULT true,
  last_seen       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_bootnodes_enode_network UNIQUE (enode, network)
);

-- GET filters WHERE network = $1 [AND client_type = $2] AND is_active = true
-- AND last_seen > NOW() - INTERVAL '1 hour' ORDER BY last_seen DESC.
CREATE INDEX IF NOT EXISTS idx_bootnodes_network_active_seen
  ON skynet.bootnodes (network, is_active, last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_bootnodes_network_client_active_seen
  ON skynet.bootnodes (network, client_type, is_active, last_seen DESC);

COMMENT ON TABLE skynet.bootnodes IS
  'Bootnode enodes reported by SkyOne fleet agents, upserted on (enode, network). Freshness enforced at read time via last_seen.';

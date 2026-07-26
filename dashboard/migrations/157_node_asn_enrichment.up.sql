-- Migration 157 (up): ASN / hosting-provider enrichment on skynet.nodes
-- (issue #644).
--
-- The geo-enrich worker (lib/geo-enrich.ts) resolves node IPs via ip-api.com;
-- this adds the columns it needs to also persist the autonomous system and
-- the normalized hosting provider per node, powering the per-ASN /
-- per-provider concentration analytics served by
-- /api/v1/network/concentration.

ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS asn INTEGER,
  ADD COLUMN IF NOT EXISTS asn_name VARCHAR(255),
  ADD COLUMN IF NOT EXISTS hosting_provider VARCHAR(100);

-- Concentration queries group active nodes by provider.
CREATE INDEX IF NOT EXISTS idx_nodes_hosting_provider
  ON skynet.nodes (hosting_provider)
  WHERE hosting_provider IS NOT NULL;

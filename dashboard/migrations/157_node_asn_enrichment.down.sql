-- Migration 157 (down): drop ASN / hosting-provider enrichment columns
-- from skynet.nodes (issue #644).

DROP INDEX IF EXISTS skynet.idx_nodes_hosting_provider;

ALTER TABLE skynet.nodes
  DROP COLUMN IF EXISTS hosting_provider,
  DROP COLUMN IF EXISTS asn_name,
  DROP COLUMN IF EXISTS asn;

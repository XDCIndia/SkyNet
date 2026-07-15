-- Migration 005: Peer geo lookup cache
-- Caches MaxMind GeoIP results per IP so we don't re-lookup the same peer IP on every heartbeat.

CREATE TABLE IF NOT EXISTS skynet.peer_geo (
  ip INET PRIMARY KEY,
  lat FLOAT,
  lng FLOAT,
  country VARCHAR(100),
  country_code VARCHAR(5),
  city VARCHAR(100),
  asn BIGINT,
  asn_name VARCHAR(200),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_peer_geo_updated_at
  ON skynet.peer_geo (updated_at);

COMMENT ON TABLE skynet.peer_geo IS
  'GeoIP enrichment cache for external peer IPs. Populated on heartbeat ingestion when GeoIP databases are available.';

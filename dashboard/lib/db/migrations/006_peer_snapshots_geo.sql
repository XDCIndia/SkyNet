-- Migration 006: Add geo coordinates to peer_snapshots
-- Stores the resolved lat/lng and country code on each snapshot so the globe
-- can render peer locations without joining peer_geo every time.

ALTER TABLE skynet.peer_snapshots
  ADD COLUMN IF NOT EXISTS lat FLOAT,
  ADD COLUMN IF NOT EXISTS lng FLOAT,
  ADD COLUMN IF NOT EXISTS country_code VARCHAR(5);

CREATE INDEX IF NOT EXISTS idx_peer_snapshots_geo
  ON skynet.peer_snapshots (lat, lng)
  WHERE lat IS NOT NULL AND lng IS NOT NULL;

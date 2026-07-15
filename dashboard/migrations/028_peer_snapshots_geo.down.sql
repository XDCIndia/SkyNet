DROP INDEX IF EXISTS skynet.idx_peer_snapshots_geo;
ALTER TABLE skynet.peer_snapshots
  DROP COLUMN IF EXISTS lat,
  DROP COLUMN IF EXISTS lng,
  DROP COLUMN IF EXISTS country_code;

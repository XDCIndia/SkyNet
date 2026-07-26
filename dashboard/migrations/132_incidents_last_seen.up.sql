-- Migration 132: Add last_seen column to incidents table
-- Required by /api/v1/incidents GET/POST which order by and update last_seen.
ALTER TABLE skynet.incidents
  ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ;

-- Backfill existing rows so ORDER BY i.last_seen DESC does not put them last.
UPDATE skynet.incidents
  SET last_seen = COALESCE(first_seen, detected_at, NOW())
  WHERE last_seen IS NULL;

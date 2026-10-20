-- 252: public registration quota + approval state (#1173).
CREATE TABLE IF NOT EXISTS skynet.registration_attempts (
  id         BIGSERIAL PRIMARY KEY,
  ip         TEXT        NOT NULL,
  email      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_registration_attempts_ip ON skynet.registration_attempts (ip, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_registration_attempts_email ON skynet.registration_attempts (email, created_at DESC) WHERE email IS NOT NULL;

-- Existing rows backfill to 'approved' (default), so deploy changes nothing.
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS registration_status VARCHAR(10) NOT NULL DEFAULT 'approved';
ALTER TABLE skynet.nodes DROP CONSTRAINT IF EXISTS nodes_registration_status_check;
ALTER TABLE skynet.nodes ADD CONSTRAINT nodes_registration_status_check
  CHECK (registration_status IN ('pending', 'approved', 'rejected'));
CREATE INDEX IF NOT EXISTS idx_nodes_registration_pending ON skynet.nodes (created_at) WHERE registration_status = 'pending';

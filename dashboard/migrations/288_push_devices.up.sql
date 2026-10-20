-- 288: Expo push device tokens per operator (#1161). owner = RBAC email or a
-- hash of the API key; one row per token, re-registering moves it to the caller.
CREATE TABLE IF NOT EXISTS skynet.push_devices (
  id           BIGSERIAL PRIMARY KEY,
  owner        TEXT NOT NULL,
  token        TEXT NOT NULL UNIQUE,
  platform     TEXT NOT NULL DEFAULT 'unknown',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_push_devices_owner ON skynet.push_devices (owner);

-- Expo send tickets awaiting a receipt check (#1161). Rows are removed once the
-- receipt is read, or after 24h (Expo keeps receipts that long).
CREATE TABLE IF NOT EXISTS skynet.push_tickets (
  ticket_id  TEXT PRIMARY KEY,
  token      TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_push_tickets_created ON skynet.push_tickets (created_at);

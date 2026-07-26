-- Issue #725: SSL certificate & domain expiry monitors.
--
-- skynet.expiry_monitors holds one row per monitored endpoint (kind='tls',
-- refreshed via periodic TLS handshakes) or registrable domain (kind='domain',
-- refreshed via RDAP lookups). The ExpiryMonitor background job
-- (lib/expiry-monitor.ts, wired in services/background-jobs.ts) refreshes
-- expires_at and fires 30/14/7-day threshold alerts into skynet.alerts.
CREATE TABLE IF NOT EXISTS skynet.expiry_monitors (
  id                   BIGSERIAL PRIMARY KEY,
  kind                 TEXT NOT NULL CHECK (kind IN ('tls', 'domain')),
  target               TEXT NOT NULL,
  port                 INTEGER NOT NULL DEFAULT 443,
  label                TEXT NOT NULL,
  chain_id             INTEGER,                -- 50 mainnet / 51 apothem / NULL = generic
  is_active            BOOLEAN NOT NULL DEFAULT true,
  expires_at           TIMESTAMPTZ,            -- cert notAfter / registry expiry date
  issuer               TEXT,                   -- cert issuer org/CN (tls only)
  subject              TEXT,                   -- cert subject CN (tls only)
  last_checked_at      TIMESTAMPTZ,
  last_error           TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One monitor per (kind, target, port); target match is case-insensitive.
CREATE UNIQUE INDEX IF NOT EXISTS idx_expiry_monitors_target
  ON skynet.expiry_monitors (kind, lower(target), port);

-- The poller scans active monitors every cycle.
CREATE INDEX IF NOT EXISTS idx_expiry_monitors_active
  ON skynet.expiry_monitors (kind, id)
  WHERE is_active = true;

COMMENT ON TABLE skynet.expiry_monitors IS 'Issue #725: TLS certificate and domain registration expiry monitors, refreshed by the ExpiryMonitor background job';

-- Seed the official XDC endpoints (idempotent).
INSERT INTO skynet.expiry_monitors (kind, target, port, label, chain_id)
VALUES
  ('tls',    'rpc.xdc.org',         443, 'Mainnet RPC (rpc.xdc.org)',         50),
  ('tls',    'rpc.xdc.network',     443, 'Mainnet RPC (rpc.xdc.network)',     50),
  ('tls',    'rpc.apothem.network', 443, 'Apothem RPC (rpc.apothem.network)', 51),
  ('tls',    'xdcscan.com',         443, 'XDCScan explorer',                  50),
  ('domain', 'xdc.org',             443, 'xdc.org domain',                    NULL),
  ('domain', 'xdc.network',         443, 'xdc.network domain',                NULL),
  ('domain', 'apothem.network',     443, 'apothem.network domain',            51),
  ('domain', 'xdcscan.com',         443, 'xdcscan.com domain',                50)
ON CONFLICT DO NOTHING;

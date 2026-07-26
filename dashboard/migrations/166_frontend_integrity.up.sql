-- Issue #761: Ecosystem frontend integrity monitoring (DNS / SSL / content-hash).
--
-- skynet.frontend_integrity_monitors holds one row per watched ecosystem
-- property (website, explorer, docs, …). The FrontendIntegrityMonitor
-- background job (lib/frontend-integrity.ts, wired in
-- services/background-jobs.ts) probes the enabled aspects at each monitor's
-- own interval_seconds cadence:
--
--   check_dns     → A/AAAA/NS records for the URL hostname
--   check_tls     → SHA-256 fingerprint of the presented TLS certificate
--   check_content → SHA-256 hash of the fetched page body
--
-- The first successful probe of an aspect establishes its baseline; later
-- probes that diverge fire deduped alerts into skynet.alerts (DNS/TLS drift =
-- critical, content drift = warning) and auto-resolve when the observed value
-- returns to the baseline.
CREATE TABLE IF NOT EXISTS skynet.frontend_integrity_monitors (
  id                   BIGSERIAL PRIMARY KEY,
  name                 TEXT NOT NULL,
  url                  TEXT NOT NULL,
  check_dns            BOOLEAN NOT NULL DEFAULT true,
  check_tls            BOOLEAN NOT NULL DEFAULT true,
  check_content        BOOLEAN NOT NULL DEFAULT true,
  interval_seconds     INTEGER NOT NULL DEFAULT 3600
                       CHECK (interval_seconds BETWEEN 300 AND 86400),
  is_active            BOOLEAN NOT NULL DEFAULT true,
  dns_records          JSONB,              -- baseline {"A":[…],"AAAA":[…],"NS":[…]}
  tls_fingerprint      TEXT,               -- baseline SHA-256 cert fingerprint (hex)
  content_hash         TEXT,               -- baseline SHA-256 of page body (hex)
  last_checked_at      TIMESTAMPTZ,
  last_changed_at      TIMESTAMPTZ,        -- last time any aspect drifted from baseline
  last_error           TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One monitor per property URL; URL match is case-insensitive.
CREATE UNIQUE INDEX IF NOT EXISTS idx_frontend_integrity_url
  ON skynet.frontend_integrity_monitors (lower(url));

-- The poller scans active monitors every cycle.
CREATE INDEX IF NOT EXISTS idx_frontend_integrity_active
  ON skynet.frontend_integrity_monitors (id)
  WHERE is_active = true;

COMMENT ON TABLE skynet.frontend_integrity_monitors IS 'Issue #761: ecosystem frontend integrity watchlist (DNS records, TLS cert fingerprints, page content hashes), probed by the FrontendIntegrityMonitor background job';

-- Seed the core XDC ecosystem properties (idempotent; ≥5 per #761).
INSERT INTO skynet.frontend_integrity_monitors (name, url)
VALUES
  ('XDC Foundation',   'https://xdc.org'),
  ('XinFin',           'https://www.xinfin.org'),
  ('XDCScan Explorer', 'https://xdcscan.com'),
  ('XDC Network',      'https://xdc.network'),
  ('Apothem Network',  'https://apothem.network'),
  ('XDC Docs',         'https://docs.xdc.org')
ON CONFLICT DO NOTHING;

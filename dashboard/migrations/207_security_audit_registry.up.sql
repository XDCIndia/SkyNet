-- Migration 207 (up): Security audit registry + bug-bounty/disclosure feed
-- (Issue #665)
--
-- skynet.security_audits — operator-registered security audits, merged with
-- the curated in-git registry (CURATED_SECURITY_AUDITS in
-- lib/security-audit-registry.ts) by the /api/v1/security/audits route:
--
--   audit_id            — stable slug id; the upsert key (operator re-posts
--                         correct earlier registrations in place).
--   firm / scope        — who audited what.
--   audit_date          — completion/publication date; NULL allowed so
--                         'planned' audits without a date can be registered.
--   status              — 'completed' | 'in-progress' | 'planned'.
--   findings_*          — finding counts by severity (non-negative).
--   source              — origin label ('operator' for API registrations).
--
-- skynet.security_disclosures — advisories observed on enabled disclosure
-- feeds by the DisclosureFeedMonitor job:
--
--   advisory_id / source — the upsert key; one row per (advisory, feed).
--   severity             — 'critical' | 'high' | 'medium' | 'low' | 'info'.
--   first_seen_at / last_seen_at — when SkyNet first/last observed the
--                          advisory on a feed.
--
-- Rollback: 207_security_audit_registry.down.sql

CREATE TABLE IF NOT EXISTS skynet.security_audits (
  id                BIGSERIAL PRIMARY KEY,
  audit_id          TEXT        NOT NULL,
  firm              TEXT        NOT NULL,
  scope             TEXT        NOT NULL,
  audit_date        DATE,
  report_url        TEXT        NOT NULL,
  status            VARCHAR(16) NOT NULL,
  findings_critical INTEGER     NOT NULL DEFAULT 0,
  findings_high     INTEGER     NOT NULL DEFAULT 0,
  findings_medium   INTEGER     NOT NULL DEFAULT 0,
  findings_low      INTEGER     NOT NULL DEFAULT 0,
  source            TEXT        NOT NULL DEFAULT 'operator',
  notes             TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT security_audits_status_check
    CHECK (status IN ('completed', 'in-progress', 'planned')),
  CONSTRAINT security_audits_findings_check
    CHECK (findings_critical >= 0 AND findings_high >= 0
       AND findings_medium >= 0 AND findings_low >= 0),
  CONSTRAINT security_audits_unique
    UNIQUE (audit_id)
);

-- The registry read merges stored audits newest-first.
CREATE INDEX IF NOT EXISTS idx_security_audits_date
  ON skynet.security_audits (audit_date DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS skynet.security_disclosures (
  id            BIGSERIAL PRIMARY KEY,
  advisory_id   TEXT        NOT NULL,
  title         TEXT        NOT NULL,
  severity      VARCHAR(16) NOT NULL,
  url           TEXT,
  source        TEXT        NOT NULL,
  published_at  TIMESTAMPTZ,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT security_disclosures_severity_check
    CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  CONSTRAINT security_disclosures_unique
    UNIQUE (advisory_id, source)
);

-- The API reads disclosures newest-first, optionally filtered by severity.
CREATE INDEX IF NOT EXISTS idx_security_disclosures_seen
  ON skynet.security_disclosures (last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_security_disclosures_severity
  ON skynet.security_disclosures (severity, last_seen_at DESC);

COMMENT ON TABLE skynet.security_audits IS 'Issue #665: operator-registered security audits, merged with the curated in-git registry';
COMMENT ON TABLE skynet.security_disclosures IS 'Issue #665: security advisories observed on enabled bug-bounty/disclosure feeds';

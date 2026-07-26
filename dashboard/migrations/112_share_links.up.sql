-- Migration 112 (up): skynet.share_links — public shareable read-only
-- dashboard links (issue #500).
--
-- A share link is an opaque, unguessable token (192-bit, base64url) that
-- renders a curated read-only stats view at /share/<token> with no auth —
-- network summary + node table, IPs stripped (the masked anon payload from
-- lib/stats-payload with the ip field nulled). Links can carry an optional
-- expiry and can be revoked by an admin; revoked/expired links render a
-- "no longer available" page, never data.
--
-- No PII: `created_by` records which API key identity created the link
-- (ops audit trail), `label` is a free-text display caption shown on the
-- public page (operator-provided, always rendered through React escaping).

CREATE TABLE IF NOT EXISTS skynet.share_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token TEXT NOT NULL,
  label TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

-- Token lookup is the hot path (every public page view) — unique index.
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_links_token ON skynet.share_links(token);
-- Admin listing / cleanup scans.
CREATE INDEX IF NOT EXISTS idx_share_links_created_at ON skynet.share_links(created_at);

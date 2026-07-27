-- Migration 183 (up): Public network security posture score — snapshot
-- history (Issue #706)
--
-- One row per posture evaluation computed by GET /api/v1/security/posture
-- (scoring logic in dashboard/lib/security-posture.ts):
--
--   score       — 0-100 weighted aggregate across the five posture
--                 components (CVE exposure, client diversity, version
--                 currency, config drift, active alerts). NULL when the
--                 fleet is empty — there is nothing to vouch for.
--   tier        — excellent | good | fair | poor | critical | unknown
--                 ('unknown' pairs with a NULL score).
--   total_nodes — fleet size the score was computed over.
--   components  — per-component sub-scores, weights and explanations
--                 (JSONB, the SecurityPosture.components payload).
--   signals     — raw PostureSignals the score was derived from (JSONB),
--                 kept for auditability when defaults change later.
--
-- The endpoint serves the current score live and reads this table for the
-- optional ?history= trail. Rollback: 183_security_posture.down.sql

CREATE TABLE IF NOT EXISTS skynet.network_security_posture (
  id          BIGSERIAL PRIMARY KEY,
  score       SMALLINT,
  tier        VARCHAR(16) NOT NULL,
  total_nodes INTEGER     NOT NULL DEFAULT 0,
  components  JSONB       NOT NULL DEFAULT '{}',
  signals     JSONB       NOT NULL DEFAULT '{}',
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT network_security_posture_score_check
    CHECK (score IS NULL OR (score >= 0 AND score <= 100)),
  CONSTRAINT network_security_posture_tier_check
    CHECK (tier IN ('excellent', 'good', 'fair', 'poor', 'critical', 'unknown'))
);

-- History is read newest-first.
CREATE INDEX IF NOT EXISTS idx_network_security_posture_computed
  ON skynet.network_security_posture (computed_at DESC);

COMMENT ON TABLE skynet.network_security_posture IS 'Issue #706: snapshot history of the public network security posture score (0-100) with tier classification';

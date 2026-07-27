-- Migration 187 (up): Operator security self-assessment scorecard
-- (CCSS-style) — submission history (Issue #684)
--
-- One row per assessment submitted via POST /api/v1/security/scorecard
-- (catalog + scoring in dashboard/lib/operator-scorecard.ts):
--
--   operator        — free-form operator/masternode label supplied at
--                     submission time ('anonymous' when omitted).
--   node_id         — optional SkyNet node id the assessment refers to.
--   answers         — raw { controlId: level } payload (JSONB), kept for
--                     auditability when the catalog evolves.
--   score           — 0-100 weighted score across the whole catalog.
--   certified_level — CCSS-style certified level 0-3 (0 = below Level I).
--   aspect_scores   — per-aspect sub-scores (JSONB, AspectResult[]).
--   gaps            — prioritized remediation list (JSONB, ScorecardGap[]).
--
-- The GET endpoint serves the fixed control catalog and reads this table
-- for the optional ?history= trail. Rollback:
-- 187_operator_security_scorecard.down.sql

CREATE TABLE IF NOT EXISTS skynet.operator_security_assessments (
  id              BIGSERIAL PRIMARY KEY,
  operator        VARCHAR(120) NOT NULL DEFAULT 'anonymous',
  node_id         VARCHAR(120),
  answers         JSONB        NOT NULL DEFAULT '{}',
  score           SMALLINT     NOT NULL,
  certified_level SMALLINT     NOT NULL,
  aspect_scores   JSONB        NOT NULL DEFAULT '[]',
  gaps            JSONB        NOT NULL DEFAULT '[]',
  notes           TEXT,
  submitted_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT operator_security_assessments_score_check
    CHECK (score >= 0 AND score <= 100),
  CONSTRAINT operator_security_assessments_level_check
    CHECK (certified_level >= 0 AND certified_level <= 3)
);

-- History is read newest-first, optionally per operator/node.
CREATE INDEX IF NOT EXISTS idx_operator_security_assessments_submitted
  ON skynet.operator_security_assessments (submitted_at DESC);

COMMENT ON TABLE skynet.operator_security_assessments IS 'Issue #684: operator security self-assessment scorecard (CCSS-style) submissions with score, certified level and gap analysis';

-- Migration 160 (up): operator registry + node→operator attributions
-- (Issue #646).
--
-- skynet.operators is the operator registry: one row per known node
-- operator (foundation, hosting provider, community validator, ...),
-- keyed by a stable lowercase slug. `verified` marks an operator confirmed
-- by a master API key holder; self-service registration lands unverified.
--
-- skynet.operator_attributions maps a node key (the normalized ethstats
-- node name, lowercase) to an operator, recording HOW the attribution was
-- made (`source`): 'manual' for operator/admin-claimed mappings written via
-- the API, or one of the clustering heuristics ('registration_address',
-- 'coinbase', 'ip_heuristic') when a computed attribution is persisted.
-- Manual attributions always win over heuristic ones — the diversity
-- endpoint merges live heuristic clusters under stored manual rows.

CREATE TABLE IF NOT EXISTS skynet.operators (
  id          BIGSERIAL PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,          -- stable machine key, e.g. 'xdc-foundation'
  name        TEXT NOT NULL,                 -- display name
  website     TEXT,
  contact     TEXT,
  verified    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_operators_name
  ON skynet.operators (name);

CREATE TABLE IF NOT EXISTS skynet.operator_attributions (
  node_key     TEXT PRIMARY KEY,             -- normalized node name (lowercase)
  operator_id  BIGINT NOT NULL REFERENCES skynet.operators(id) ON DELETE CASCADE,
  source       TEXT NOT NULL DEFAULT 'manual'
               CHECK (source IN ('manual', 'registration_address', 'coinbase', 'ip_heuristic')),
  confidence   NUMERIC(4,3) NOT NULL DEFAULT 1.0
               CHECK (confidence >= 0 AND confidence <= 1),
  note         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_operator_attributions_operator
  ON skynet.operator_attributions (operator_id);

COMMENT ON TABLE skynet.operators IS 'Operator registry for operator-weighted diversity (#646); verified=true only via master API key';
COMMENT ON TABLE skynet.operator_attributions IS 'Node→operator attributions with source tracking (#646); manual attributions override clustering heuristics';

-- 250: operator-managed ingest denylist (#1141) + audit kinds for rejections.
CREATE TABLE IF NOT EXISTS skynet.ingest_denylist (
  id         BIGSERIAL PRIMARY KEY,
  kind       VARCHAR(20) NOT NULL CHECK (kind IN ('ip', 'cidr', 'node_id', 'chain_pattern')),
  value      TEXT        NOT NULL,
  reason     TEXT,
  created_by TEXT,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (kind, value)
);

ALTER TABLE skynet.ingest_audit_findings DROP CONSTRAINT IF EXISTS ingest_audit_findings_kind_check;
ALTER TABLE skynet.ingest_audit_findings ADD CONSTRAINT ingest_audit_findings_kind_check
  CHECK (kind IN ('silent_node', 'metric_gap', 'out_of_order', 'cardinality', 'denylist_reject', 'signature_reject'));

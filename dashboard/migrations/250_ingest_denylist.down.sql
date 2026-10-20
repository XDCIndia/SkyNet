DELETE FROM skynet.ingest_audit_findings WHERE kind IN ('denylist_reject', 'signature_reject');
ALTER TABLE skynet.ingest_audit_findings DROP CONSTRAINT IF EXISTS ingest_audit_findings_kind_check;
ALTER TABLE skynet.ingest_audit_findings ADD CONSTRAINT ingest_audit_findings_kind_check
  CHECK (kind IN ('silent_node', 'metric_gap', 'out_of_order', 'cardinality'));
DROP TABLE IF EXISTS skynet.ingest_denylist;

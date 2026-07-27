-- Migration 187 (down): rollback ingest observability tables (Issue #685)

DROP TABLE IF EXISTS skynet.ingest_audit_findings;
DROP TABLE IF EXISTS skynet.ingest_traces;

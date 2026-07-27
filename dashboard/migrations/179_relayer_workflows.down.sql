-- Migration 179 (down): drop the relayer workflow registry and its execution
-- audit trail (Issue #707).

DROP TABLE IF EXISTS skynet.relayer_workflow_executions;
DROP TABLE IF EXISTS skynet.relayer_workflows;

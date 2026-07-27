-- Migration 176 (up): agent-executable runbook playbooks (Issue #751).
--
-- Migration 033 created the runbook engine tables for the original
-- dry-run/live executor. #751 extends the engine with a declarative
-- playbook format (blast-radius classification + source remediation
-- script), arbitrary destructive actions gating on approval (so the
-- pending step's params must be snapshotted), and rollback of executed
-- destructive steps (new terminal status + operator audit columns).

ALTER TABLE skynet.runbooks
  ADD COLUMN IF NOT EXISTS blast_radius VARCHAR(10) NOT NULL DEFAULT 'node'
    CHECK (blast_radius IN ('node','service','network')),
  ADD COLUMN IF NOT EXISTS source_script VARCHAR(200);

ALTER TABLE skynet.runbook_runs
  ADD COLUMN IF NOT EXISTS pending_params JSONB,
  ADD COLUMN IF NOT EXISTS rolled_back_by VARCHAR(100),
  ADD COLUMN IF NOT EXISTS rolled_back_at TIMESTAMPTZ;

-- 'rolled_back' is a new terminal status; Postgres cannot ALTER a CHECK,
-- so drop and re-add with the extended set.
ALTER TABLE skynet.runbook_runs
  DROP CONSTRAINT IF EXISTS runbook_runs_status_check;
ALTER TABLE skynet.runbook_runs
  ADD CONSTRAINT runbook_runs_status_check
  CHECK (status IN ('running','awaiting_approval','completed','failed','aborted','rejected','rolled_back'));

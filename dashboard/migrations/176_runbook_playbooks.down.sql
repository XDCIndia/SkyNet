-- Migration 176 (down): revert the #751 playbook columns (Issue #751).

-- Any run already marked 'rolled_back' must be re-labelled before the
-- status CHECK can be narrowed again.
UPDATE skynet.runbook_runs SET status = 'completed' WHERE status = 'rolled_back';

ALTER TABLE skynet.runbook_runs
  DROP CONSTRAINT IF EXISTS runbook_runs_status_check;
ALTER TABLE skynet.runbook_runs
  ADD CONSTRAINT runbook_runs_status_check
  CHECK (status IN ('running','awaiting_approval','completed','failed','aborted','rejected'));

ALTER TABLE skynet.runbook_runs
  DROP COLUMN IF EXISTS pending_params,
  DROP COLUMN IF EXISTS rolled_back_by,
  DROP COLUMN IF EXISTS rolled_back_at;

ALTER TABLE skynet.runbooks
  DROP COLUMN IF EXISTS blast_radius,
  DROP COLUMN IF EXISTS source_script;

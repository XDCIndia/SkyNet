ALTER TABLE skynet.issues DROP CONSTRAINT IF EXISTS issues_status_check;
ALTER TABLE skynet.issues DROP COLUMN IF EXISTS resolved_by;

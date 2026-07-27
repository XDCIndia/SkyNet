-- Migration 213: Add resolution tracking fields to issues table
-- Supports resolved_by user attribution and status lifecycle for issue #102.
ALTER TABLE skynet.issues
  ADD COLUMN IF NOT EXISTS resolved_by VARCHAR(100);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'issues_status_check'
  ) THEN
    ALTER TABLE skynet.issues
      ADD CONSTRAINT issues_status_check
      CHECK (status = ANY (ARRAY['open','investigating','resolved','ignored']));
  END IF;
END $$;

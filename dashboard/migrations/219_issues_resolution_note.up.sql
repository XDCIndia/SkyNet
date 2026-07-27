-- Migration 219: Add resolution_note to issues table
-- Supports a required reason on bulk close/resolve (issue #102 deliverable 2).
-- Mirrors the resolved_by/resolved_at lifecycle added in migration 213: set
-- when an issue transitions to 'resolved', cleared on reopen/ignore.
ALTER TABLE skynet.issues
  ADD COLUMN IF NOT EXISTS resolution_note TEXT;

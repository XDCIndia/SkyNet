-- Migration 223 (down): drop the severity/status CHECK constraints.
ALTER TABLE skynet.alerts DROP CONSTRAINT IF EXISTS alerts_severity_check;
ALTER TABLE skynet.alerts DROP CONSTRAINT IF EXISTS alerts_status_check;
ALTER TABLE skynet.issues DROP CONSTRAINT IF EXISTS issues_severity_check;

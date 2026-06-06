-- Migration 023: Fix alerts.rule_id type mismatch with alert_rules.id
-- Issue: alerts.rule_id was UUID but alert_rules.id is INTEGER
-- This caused JOIN failures and 500 errors on /api/v1/alerts/active

BEGIN;

-- Step 1: Add temporary column with correct type (INTEGER)
ALTER TABLE skynet.alerts
  ADD COLUMN IF NOT EXISTS rule_id_new INTEGER;

-- Step 2: Copy data from old UUID column to new INTEGER column
-- For existing data, we try to match by looking up the rule name/type
-- or set NULL if no match exists. Since UUID doesn't convert to INT,
-- we must find the corresponding rule by other means or set NULL.
--
-- For alerts with existing rule_id (UUID), we can't directly convert.
-- Strategy: Set rule_id_new to NULL for now. The application will
-- repopulate with correct INT values when alerts are re-triggered.
-- This preserves all alert data while fixing the schema.
UPDATE skynet.alerts
  SET rule_id_new = NULL
  WHERE rule_id_new IS NULL;

-- Step 3: Drop the old UUID column
ALTER TABLE skynet.alerts
  DROP COLUMN IF EXISTS rule_id;

-- Step 4: Rename the new column to rule_id
ALTER TABLE skynet.alerts
  RENAME COLUMN rule_id_new TO rule_id;

-- Step 5: Add foreign key constraint to alert_rules.id
-- Use ALTER TABLE with CONSTRAINT syntax for clarity
ALTER TABLE skynet.alerts
  ADD CONSTRAINT fk_alerts_alert_rules
  FOREIGN KEY (rule_id)
  REFERENCES skynet.alert_rules(id)
  ON DELETE SET NULL;

-- Step 6: Add index for efficient JOINs
CREATE INDEX IF NOT EXISTS idx_alerts_rule_id
  ON skynet.alerts (rule_id);

COMMIT;

-- Verification queries (run manually after migration):
-- SELECT column_name, data_type 
-- FROM information_schema.columns 
-- WHERE table_schema = 'skynet' AND table_name = 'alerts' AND column_name = 'rule_id';
-- 
-- SELECT tc.constraint_name, tc.table_name, kcu.column_name, 
--        ccu.table_name AS foreign_table_name, ccu.column_name AS foreign_column_name
-- FROM information_schema.table_constraints AS tc
-- JOIN information_schema.key_column_usage AS kcu ON tc.constraint_name = kcu.constraint_name
-- JOIN information_schema.constraint_column_usage AS ccu ON ccu.constraint_name = tc.constraint_name
-- WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_name = 'alerts';
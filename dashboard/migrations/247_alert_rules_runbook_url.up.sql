-- 247: per-rule runbook URL (#1172). NULL = use the default for the rule's
-- condition type (lib/alert-runbooks.ts). http(s) only, enforced by the API.
ALTER TABLE skynet.alert_rules
  ADD COLUMN IF NOT EXISTS runbook_url TEXT;

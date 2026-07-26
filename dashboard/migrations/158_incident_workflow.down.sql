-- Migration 158 (down): incident workflow — roles, lifecycle, auto timeline (issue #645).

DROP TABLE IF EXISTS skynet.incident_timeline;

ALTER TABLE skynet.incidents
  DROP CONSTRAINT IF EXISTS incidents_lifecycle_check;

ALTER TABLE skynet.incidents
  DROP COLUMN IF EXISTS commander,
  DROP COLUMN IF EXISTS comms_lead,
  DROP COLUMN IF EXISTS lifecycle,
  DROP COLUMN IF EXISTS declared_at,
  DROP COLUMN IF EXISTS mitigating_at,
  DROP COLUMN IF EXISTS postmortem_draft,
  DROP COLUMN IF EXISTS status_page_prompted;

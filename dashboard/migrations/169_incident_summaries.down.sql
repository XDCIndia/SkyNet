-- Migration 169 (down): live AI stakeholder summaries during incidents (issue #748).

DROP TABLE IF EXISTS skynet.status_page_updates;
DROP TABLE IF EXISTS skynet.incident_summaries;

-- Restore the migration-158 event-type list (pre-#748, without the summary event).
ALTER TABLE skynet.incident_timeline
  DROP CONSTRAINT IF EXISTS incident_timeline_event_type_check;

ALTER TABLE skynet.incident_timeline
  ADD CONSTRAINT incident_timeline_event_type_check
  CHECK (event_type IN (
    'declared',
    'lifecycle',
    'role',
    'alert',
    'node_state',
    'note',
    'status_page_prompt',
    'postmortem'
  ));

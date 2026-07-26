/**
 * Static guard for migration 169 — live stakeholder summaries (#748).
 *
 * lib/incident-summaries.ts and the /api/v1/incidents/[id]/summaries routes
 * rely on skynet.incident_summaries and skynet.status_page_updates plus the
 * 'summary' timeline event type; this test verifies the migration creates
 * them with the constraints the code assumes, and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '169_incident_summaries.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '169_incident_summaries.down.sql'), 'utf-8');

describe('migration 169 — incident stakeholder summaries (#748)', () => {
  it('creates skynet.incident_summaries keyed to incidents with cascade delete', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.incident_summaries\b/i);
    expect(upSql).toMatch(/incident_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+skynet\.incidents\(id\)\s+ON\s+DELETE\s+CASCADE/i);
  });

  it('constrains tone to the templates in lib/incident-summaries.ts', () => {
    for (const tone of ['public', 'technical', 'executive']) {
      expect(upSql, `missing tone ${tone}`).toContain(`'${tone}'`);
    }
    expect(upSql).toMatch(/CHECK\s*\(\s*tone\s+IN/i);
  });

  it('constrains status to draft / published', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*status\s+IN\s*\(\s*'draft'\s*,\s*'published'\s*\)/i);
  });

  it('carries the edit-before-publish and publish bookkeeping columns', () => {
    for (const column of ['content', 'edited', 'generated_by', 'published_channels', 'published_at']) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('creates skynet.status_page_updates for the public status page', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.status_page_updates\b/i);
    expect(upSql).toMatch(/REFERENCES\s+skynet\.incident_summaries\(id\)\s+ON\s+DELETE\s+SET\s+NULL/i);
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.status_page_updates\s*\(\s*published_at\s+DESC\s*\)/i);
  });

  it("extends the incident_timeline event_type CHECK with 'summary'", () => {
    expect(upSql).toContain("'summary'");
    expect(upSql).toMatch(/ALTER\s+TABLE\s+skynet\.incident_timeline\s+ADD\s+CONSTRAINT\s+incident_timeline_event_type_check/i);
    // …and keeps every pre-existing event type.
    for (const type of ['declared', 'lifecycle', 'role', 'alert', 'node_state', 'note', 'status_page_prompt', 'postmortem']) {
      expect(upSql, `dropped event type ${type}`).toContain(`'${type}'`);
    }
  });

  it('ships a paired down migration that drops the tables and restores the event CHECK', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.status_page_updates\b/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.incident_summaries\b/i);
    expect(downSql).toMatch(/ALTER\s+TABLE\s+skynet\.incident_timeline\s+ADD\s+CONSTRAINT\s+incident_timeline_event_type_check/i);
    expect(downSql).not.toContain("'summary'");
  });
});

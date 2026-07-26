/**
 * Static guard for migration 158 — incident workflow tables/columns (#645).
 *
 * lib/incident-workflow.ts and the /api/v1/incidents workflow routes rely on
 * the commander/comms_lead/lifecycle columns on skynet.incidents and on the
 * skynet.incident_timeline table; this test verifies the migration creates
 * them with the constraints the code assumes, and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '158_incident_workflow.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '158_incident_workflow.down.sql'), 'utf-8');

describe('migration 158 — incident workflow (#645)', () => {
  it('extends skynet.incidents with role columns', () => {
    expect(upSql).toMatch(/ALTER\s+TABLE\s+skynet\.incidents/i);
    expect(upSql).toContain('commander');
    expect(upSql).toContain('comms_lead');
  });

  it('extends skynet.incidents with lifecycle columns and the declared→mitigating→resolved constraint', () => {
    for (const column of ['lifecycle', 'declared_at', 'mitigating_at']) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
    for (const state of ['declared', 'mitigating', 'resolved']) {
      expect(upSql, `missing lifecycle state ${state}`).toContain(`'${state}'`);
    }
    expect(upSql).toMatch(/CHECK\s*\(\s*lifecycle\s+IN/i);
  });

  it('adds postmortem_draft and status_page_prompted to skynet.incidents', () => {
    expect(upSql).toContain('postmortem_draft');
    expect(upSql).toContain('status_page_prompted');
  });

  it('creates skynet.incident_timeline keyed to incidents with cascade delete', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.incident_timeline\b/i);
    expect(upSql).toMatch(/incident_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+skynet\.incidents\(id\)\s+ON\s+DELETE\s+CASCADE/i);
  });

  it('covers every timeline event type written by lib/incident-workflow.ts', () => {
    for (const type of [
      'declared',
      'lifecycle',
      'role',
      'alert',
      'node_state',
      'note',
      'status_page_prompt',
      'postmortem',
    ]) {
      expect(upSql, `missing event type ${type}`).toContain(`'${type}'`);
    }
    expect(upSql).toMatch(/CHECK\s*\(\s*event_type\s+IN/i);
  });

  it('indexes (incident_id, occurred_at) for timeline reads', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.incident_timeline\s*\(\s*incident_id\s*,\s*occurred_at\s*\)/i,
    );
  });

  it('dedups captured alerts with a unique partial index on metadata alert_id', () => {
    expect(upSql).toMatch(
      /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.incident_timeline\s*\(\s*incident_id\s*,\s*\(metadata->>'alert_id'\)\s*\)/i,
    );
  });

  it('ships a paired down migration that drops the table and columns', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.incident_timeline\b/i);
    for (const column of [
      'commander',
      'comms_lead',
      'lifecycle',
      'declared_at',
      'mitigating_at',
      'postmortem_draft',
      'status_page_prompted',
    ]) {
      expect(downSql, `down migration missing DROP COLUMN ${column}`).toContain(column);
    }
  });
});

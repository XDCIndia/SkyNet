/**
 * Static guard for migration 173 — incident knowledge base (#752).
 *
 * lib/incident-knowledge-base.ts and the /api/v1/incidents/knowledge routes
 * rely on skynet.incident_knowledge with a generated tsvector column, a
 * partial unique index for the auto-entry upsert, and the constraints the
 * code assumes; this test verifies the migration creates them and ships a
 * paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '173_incident_knowledge_base.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '173_incident_knowledge_base.down.sql'), 'utf-8');

describe('migration 173 — incident knowledge base (#752)', () => {
  it('creates skynet.incident_knowledge with a set-null link to incidents', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.incident_knowledge\b/i);
    expect(upSql).toMatch(/incident_id\s+BIGINT\s+REFERENCES\s+skynet\.incidents\(id\)\s+ON\s+DELETE\s+SET\s+NULL/i);
  });

  it('constrains severity and source to the vocabularies the code uses', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*severity\s+IN\s*\(\s*'critical'\s*,\s*'warning'\s*,\s*'info'\s*\)/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*source\s+IN\s*\(\s*'auto'\s*,\s*'manual'\s*\)/i);
  });

  it('carries the distilled-lesson columns the lib writes', () => {
    for (const column of [
      'incident_type',
      'title',
      'summary',
      'root_cause',
      'resolution',
      'tags',
      'occurrences',
      'time_to_resolve_seconds',
      'node_name',
    ]) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('backs full-text search with a generated tsvector column and GIN index', () => {
    expect(upSql).toMatch(/search\s+tsvector\s+GENERATED\s+ALWAYS\s+AS/i);
    expect(upSql).toMatch(/USING\s+GIN\s*\(\s*search\s*\)/i);
  });

  it('enforces one auto entry per incident with a partial unique index', () => {
    expect(upSql).toMatch(
      /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.incident_knowledge\s*\(\s*incident_id\s*\)\s+WHERE\s+incident_id\s+IS\s+NOT\s+NULL/i,
    );
  });

  it('indexes tags for the tag filter', () => {
    expect(upSql).toMatch(/USING\s+GIN\s*\(\s*tags\s*\)/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.incident_knowledge\b/i);
  });
});

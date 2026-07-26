/**
 * Static guard for migration 152 — event annotations table (issue #693).
 *
 * /api/v1/annotations reads and writes skynet.event_annotations; this test
 * verifies the migration creates the table with the columns and type
 * constraint the route relies on, and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '152_event_annotations.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '152_event_annotations.down.sql'), 'utf-8');

describe('migration 152 — event_annotations table (#693)', () => {
  it('creates skynet.event_annotations', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.event_annotations\b/i,
    );
  });

  it('provides every column written or read by /api/v1/annotations', () => {
    const requiredColumns = [
      'network',
      'annotation_type',
      'title',
      'description',
      'occurred_at',
      'source',
      'metadata',
      'created_by',
      'created_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('constrains annotation_type to the five documented marker types', () => {
    for (const type of ['release', 'upgrade', 'config_change', 'auto_remediation', 'incident']) {
      expect(upSql, `missing type ${type}`).toContain(`'${type}'`);
    }
    expect(upSql).toMatch(/CHECK\s*\(\s*annotation_type\s+IN/i);
  });

  it('indexes (network, occurred_at) for chart range queries', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.event_annotations\s*\(\s*network\s*,\s*occurred_at\s*\)/i,
    );
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(
      /DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.event_annotations\b/i,
    );
  });
});

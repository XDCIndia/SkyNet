/**
 * Static guard for migration 172 — autonomous alert-investigation agent (#746).
 *
 * lib/alert-investigator.ts and the /api/v1/alerts/[id]/investigations routes
 * rely on skynet.alert_investigations; this test verifies the migration
 * creates the table with the constraints the code assumes, and ships a
 * paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '172_alert_investigations.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '172_alert_investigations.down.sql'), 'utf-8');

describe('migration 172 — alert investigations (#746)', () => {
  it('creates skynet.alert_investigations keyed to alerts with cascade delete', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.alert_investigations\b/i);
    expect(upSql).toMatch(/alert_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+skynet\.alerts\(id\)\s+ON\s+DELETE\s+CASCADE/i);
  });

  it('constrains status to completed / failed', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*status\s+IN\s*\(\s*'completed'\s*,\s*'failed'\s*\)/i);
  });

  it('constrains confidence to low / medium / high', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*confidence\s+IN\s*\(\s*'low'\s*,\s*'medium'\s*,\s*'high'\s*\)/i);
  });

  it('constrains triggered_by to auto / manual', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*triggered_by\s+IN\s*\(\s*'auto'\s*,\s*'manual'\s*\)/i);
  });

  it('carries the probable-cause, evidence, report and failure columns', () => {
    for (const column of ['probable_cause', 'evidence', 'report', 'error']) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
    expect(upSql).toMatch(/evidence\s+JSONB\s+NOT\s+NULL\s+DEFAULT\s*'\[\]'/i);
  });

  it('indexes investigations per alert, newest first', () => {
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.alert_investigations\s*\(\s*alert_id\s*,\s*created_at\s+DESC\s*\)/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.alert_investigations\b/i);
  });
});

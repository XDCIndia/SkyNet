/**
 * Static guard for issue #665 — migration 207 creates the
 * skynet.security_audits and skynet.security_disclosures tables that
 * lib/security-audit-registry.ts and the /api/v1/security/audits +
 * /api/v1/security/disclosures routes rely on: status/severity vocabulary
 * checks, non-negative finding counts, deterministic upsert keys, read
 * indexes, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '207_security_audit_registry.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '207_security_audit_registry.down.sql'), 'utf-8');

describe('migration 207 — security_audits (#665)', () => {
  it('creates skynet.security_audits', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.security_audits\b/i);
  });

  it('provides every column the registry writes', () => {
    const requiredColumns = [
      'id',
      'audit_id',
      'firm',
      'scope',
      'audit_date',
      'report_url',
      'status',
      'findings_critical',
      'findings_high',
      'findings_medium',
      'findings_low',
      'source',
      'notes',
      'created_at',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('restricts status to the known vocabulary and findings to non-negative counts', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*status\s+IN\s*\(\s*'completed'\s*,\s*'in-progress'\s*,\s*'planned'\s*\)\s*\)/i);
    expect(upSql).toMatch(/findings_critical\s*>=\s*0/i);
    expect(upSql).toMatch(/findings_low\s*>=\s*0/i);
  });

  it('has the upsert key used by ON CONFLICT (audit_id)', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*audit_id\s*\)/i);
  });
});

describe('migration 207 — security_disclosures (#665)', () => {
  it('creates skynet.security_disclosures', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.security_disclosures\b/i);
  });

  it('provides every column the feed scanner writes', () => {
    const requiredColumns = [
      'id',
      'advisory_id',
      'title',
      'severity',
      'url',
      'source',
      'published_at',
      'first_seen_at',
      'last_seen_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('restricts severity to the known vocabulary', () => {
    expect(upSql).toMatch(
      /CHECK\s*\(\s*severity\s+IN\s*\(\s*'critical'\s*,\s*'high'\s*,\s*'medium'\s*,\s*'low'\s*,\s*'info'\s*\)\s*\)/i,
    );
  });

  it('has the upsert key used by ON CONFLICT (advisory_id, source)', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*advisory_id\s*,\s*source\s*\)/i);
  });

  it('indexes newest-first reads and severity-filtered reads', () => {
    expect(upSql).toMatch(/idx_security_disclosures_seen/i);
    expect(upSql).toMatch(/idx_security_disclosures_severity/i);
  });

  it('ships a paired rollback that drops both tables', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.security_disclosures/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.security_audits/i);
  });
});

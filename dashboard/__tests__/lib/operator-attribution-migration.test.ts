/**
 * Static guard for issue #646 — migration 160 creates the
 * skynet.operators and skynet.operator_attributions tables the operator
 * registry and operator-diversity routes rely on, including the source
 * tracking constraint, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '160_operator_attribution.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '160_operator_attribution.down.sql'), 'utf-8');

describe('migration 160 — operator registry + attributions (#646)', () => {
  it('creates skynet.operators', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.operators\b/i);
  });

  it('provides every operator column the registry reads/writes', () => {
    const requiredColumns = ['id', 'slug', 'name', 'website', 'contact', 'verified', 'created_at', 'updated_at'];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('keys operators by a unique slug (target of the upsert ON CONFLICT)', () => {
    expect(upSql).toMatch(/slug\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i);
  });

  it('defaults verified to false so self-registration lands unverified', () => {
    expect(upSql).toMatch(/verified\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+FALSE/i);
  });

  it('creates skynet.operator_attributions keyed by node_key', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.operator_attributions\b/i);
    expect(upSql).toMatch(/node_key\s+TEXT\s+PRIMARY\s+KEY/i);
  });

  it('references the operator registry with cascade delete', () => {
    expect(upSql).toMatch(/REFERENCES\s+skynet\.operators\s*\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/i);
  });

  it('tracks the attribution source with a CHECK constraint', () => {
    expect(upSql).toContain('manual');
    expect(upSql).toContain('registration_address');
    expect(upSql).toContain('coinbase');
    expect(upSql).toContain('ip_heuristic');
    expect(upSql).toMatch(/source\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'manual'/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*source\s+IN\s*\(/i);
  });

  it('bounds confidence to 0–1', () => {
    expect(upSql).toMatch(/confidence\s+NUMERIC\s*\(\s*4\s*,\s*3\s*\)/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*confidence\s*>=\s*0\s+AND\s+confidence\s*<=\s*1\s*\)/i);
  });

  it('indexes attributions by operator for the registry list join', () => {
    expect(upSql).toMatch(/idx_operator_attributions_operator/i);
  });

  it('ships a paired down migration that drops both tables', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.operator_attributions/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.operators/i);
  });
});

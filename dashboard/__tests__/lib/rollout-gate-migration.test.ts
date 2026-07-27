/**
 * Static guard for issue #731 — migration 180 creates the
 * skynet.rollout_health_gates audit table the
 * /api/v1/upgrades/plans/[id]/gate routes rely on, with the cohort/status
 * constraints and the upgrade_plans foreign key the route assumes, plus a
 * paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '180_rollout_health_gates.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '180_rollout_health_gates.down.sql'),
  'utf-8'
);

describe('migration 180 — rollout_health_gates table (#731)', () => {
  it('creates skynet.rollout_health_gates', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.rollout_health_gates\b/i
    );
  });

  it('provides every column read or written by the gate route', () => {
    const requiredColumns = [
      'plan_id',
      'cohort',
      'status',
      'node_ids',
      'thresholds',
      'results',
      'healthy_percent',
      'evaluated_at',
      'evaluated_by',
      'notes',
      'created_at',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('ties gate history to upgrade plans with cascade delete', () => {
    expect(upSql).toMatch(
      /plan_id\s+INT\s+NOT\s+NULL\s+REFERENCES\s+skynet\.upgrade_plans\(id\)\s+ON\s+DELETE\s+CASCADE/i
    );
  });

  it('constrains cohort and gate status', () => {
    expect(upSql).toMatch(/cohort\s+IN\s*\('canary',\s*'fleet'\)/i);
    expect(upSql).toMatch(/status\s+IN\s*\('pending',\s*'passed',\s*'failed',\s*'halted'\)/i);
  });

  it('keeps healthy_percent within 0–100', () => {
    expect(upSql).toMatch(/healthy_percent\s+IS\s+NULL\s+OR\s+\(healthy_percent\s*>=\s*0\s+AND\s+healthy_percent\s*<=\s*100\)/i);
  });

  it('starts every gate pending and indexes the per-plan history', () => {
    expect(upSql).toMatch(/status\s+VARCHAR\(16\)\s+NOT\s+NULL\s+DEFAULT\s+'pending'/i);
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_rollout_health_gates_plan/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.rollout_health_gates/i);
  });
});

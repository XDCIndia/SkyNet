/**
 * Static guard for issue #639 — migration 206 creates the
 * skynet.validator_slo_configs storage the /api/v1/validators/slo route
 * reads SLO targets from, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '206_validator_slo.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '206_validator_slo.down.sql'), 'utf-8');

describe('migration 206 — validator SLO configs (#639)', () => {
  it('creates skynet.validator_slo_configs', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.validator_slo_configs\b/i
    );
  });

  it('provides every column read by the SLO route', () => {
    const requiredColumns = [
      'scope',
      'target_pct',
      'window_days',
      'fast_burn_threshold',
      'slow_burn_threshold',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('keys configs per scope and bounds the target below 100%', () => {
    expect(upSql).toMatch(/scope\s+TEXT\s+PRIMARY\s+KEY/i);
    expect(upSql).toMatch(/target_pct\s+>\s+0\s+AND\s+target_pct\s+<\s+100/i);
  });

  it('rolls the table back', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.validator_slo_configs/i);
  });
});

/**
 * Static guard for migration 208 — on-call rotations and schedules (#637).
 *
 * lib/oncall.ts and the /api/v1/oncall routes rely on
 * skynet.oncall_schedules / oncall_layers / oncall_overrides; this test
 * verifies the migration creates them with the constraints the code assumes
 * (rotation-type enum, positive handoff interval, participants as a jsonb
 * array, valid override window) and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '208_oncall.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '208_oncall.down.sql'), 'utf-8');

describe('migration 208 — on-call schedules (#637)', () => {
  it('creates all three tables idempotently', () => {
    for (const table of ['oncall_schedules', 'oncall_layers', 'oncall_overrides']) {
      expect(upSql, `missing table ${table}`).toMatch(
        new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+skynet\\.${table}\\b`, 'i')
      );
    }
  });

  it('carries the columns lib/oncall.ts selects', () => {
    for (const column of [
      'time_zone', 'layer_index', 'rotation_type', 'participants', 'start_at',
      'handoff_interval_days', 'user_ref', 'starts_at', 'ends_at', 'reason',
      'is_active', 'created_at', 'updated_at',
    ]) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('constrains rotation_type to the values resolveOnCall supports', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*rotation_type\s+IN\s*\(\s*'daily'\s*,\s*'weekly'\s*,\s*'custom'\s*\)\s*\)/i);
  });

  it('constrains the handoff interval and participants shape', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*handoff_interval_days\s*>\s*0\s*\)/i);
    expect(upSql).toMatch(/jsonb_typeof\s*\(\s*participants\s*\)\s*=\s*'array'/i);
  });

  it('constrains the override window (ends_at after starts_at)', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*ends_at\s*>\s*starts_at\s*\)/i);
  });

  it('cascades layers and overrides when a schedule is deleted', () => {
    const fks = upSql.match(/REFERENCES\s+skynet\.oncall_schedules\s*\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/gi);
    expect(fks).toHaveLength(2);
  });

  it('ships a paired down migration that drops the tables', () => {
    for (const table of ['oncall_overrides', 'oncall_layers', 'oncall_schedules']) {
      expect(downSql).toMatch(new RegExp(`DROP\\s+TABLE\\s+IF\\s+EXISTS\\s+skynet\\.${table}\\b`, 'i'));
    }
  });
});

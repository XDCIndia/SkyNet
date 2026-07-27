/**
 * Static guard for issue #697 — migration 186 creates the
 * skynet.replication_sinks and skynet.export_snapshots tables backing
 * lib/replication-sinks.ts, lib/historical-exports.ts and the
 * /api/v1/replication/sinks + /api/v1/exports/snapshots routes, with the
 * active-sink index behind the relay lookup, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '186_replication_sinks.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '186_replication_sinks.down.sql'), 'utf-8');

describe('migration 186 — replication sinks + export snapshots (#697)', () => {
  it('creates skynet.replication_sinks', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.replication_sinks\b/i
    );
  });

  it('creates skynet.export_snapshots', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.export_snapshots\b/i
    );
  });

  it('provides every column used by the sink manager and relay', () => {
    const requiredColumns = [
      'id',
      'name',
      'type',
      'config',
      'datasets',
      'is_active',
      'checkpoints',
      'last_success_at',
      'last_error',
      'consecutive_failures',
      'created_at',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('restricts sink types to the implemented s3/postgres sinks', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*type\s+IN\s*\(\s*'s3'\s*,\s*'postgres'\s*\)\s*\)/i);
  });

  it('stores sink config and checkpoints as jsonb', () => {
    expect(upSql).toMatch(/config\s+JSONB\s+NOT\s+NULL\s+DEFAULT\s+'\{\}'::jsonb/i);
    expect(upSql).toMatch(/checkpoints\s+JSONB\s+NOT\s+NULL\s+DEFAULT\s+'\{\}'::jsonb/i);
  });

  it('indexes active sinks for the relay lookup', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX[\s\S]*ON\s+skynet\.replication_sinks\s*\(\s*is_active\s*\)[\s\S]*WHERE\s+is_active/i
    );
  });

  it('dedupes snapshots per dataset/date/format', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*dataset\s*,\s*snapshot_date\s*,\s*format\s*\)/i);
  });

  it('has a paired rollback that drops both tables', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.export_snapshots/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.replication_sinks/i);
  });
});

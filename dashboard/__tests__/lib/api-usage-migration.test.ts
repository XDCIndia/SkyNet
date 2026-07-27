/**
 * Static guard for migration 202 — API per-key usage metering (#670).
 *
 * /api/v1/developer/usage ingests metered API calls into
 * skynet.api_usage_events and reads them back for per-key aggregates and
 * monthly-quota evaluation; this test verifies the migration creates the
 * table with the columns both code paths rely on, the lookup indexes, and
 * ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '202_api_usage_metering.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '202_api_usage_metering.down.sql'),
  'utf-8'
);

describe('migration 202 — api_usage_events table (#670)', () => {
  it('creates skynet.api_usage_events', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.api_usage_events\b/i,
    );
  });

  it('provides every column written or read by the developer/usage route', () => {
    const requiredColumns = [
      'ts',
      'key_label',
      'endpoint',
      'method',
      'status_code',
      'ok',
      'latency_ms',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('indexes window scans and per-key attribution lookups', () => {
    expect(upSql).toMatch(/ON\s+skynet\.api_usage_events\s*\(\s*ts\s+DESC\s*\)/i);
    expect(upSql).toMatch(
      /ON\s+skynet\.api_usage_events\s*\(\s*key_label\s*,\s*ts\s+DESC\s*\)/i,
    );
  });

  it('ships a paired rollback that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.api_usage_events/i);
  });
});

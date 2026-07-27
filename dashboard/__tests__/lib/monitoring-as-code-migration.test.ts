/**
 * Static guard for issue #682 — migration 196 adds the config-managed
 * identity (config_slug + config_version) to skynet.alert_rules and creates
 * the skynet.monitoring_checks desired-state table that
 * lib/monitoring-as-code.ts syncs into, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '196_monitoring_as_code.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '196_monitoring_as_code.down.sql'), 'utf-8');

describe('migration 196 — monitoring-as-code (#682)', () => {
  it('adds config_slug + config_version to skynet.alert_rules', () => {
    expect(upSql).toMatch(/ALTER\s+TABLE\s+skynet\.alert_rules/i);
    expect(upSql).toMatch(/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+config_slug\s+TEXT/i);
    expect(upSql).toMatch(/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+config_version\s+TEXT/i);
  });

  it('provides the unique upsert key used by ON CONFLICT (config_slug)', () => {
    expect(upSql).toMatch(
      /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_alert_rules_config_slug\s+ON\s+skynet\.alert_rules\s*\(\s*config_slug\s*\)/i
    );
  });

  it('creates skynet.monitoring_checks with the synced column set', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.monitoring_checks\b/i);
    const requiredColumns = [
      'config_slug',
      'name',
      'check_type',
      'target',
      'interval_seconds',
      'timeout_seconds',
      'expected_status',
      'severity',
      'enabled',
      'config_version',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
    expect(upSql).toMatch(/config_slug\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*check_type\s+IN\s*\(\s*'http'\s*,\s*'tcp'\s*\)\s*\)/i);
  });

  it('ships a paired rollback', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.monitoring_checks/i);
    expect(downSql).toMatch(/DROP\s+COLUMN\s+IF\s+EXISTS\s+config_slug/i);
    expect(downSql).toMatch(/DROP\s+COLUMN\s+IF\s+EXISTS\s+config_version/i);
  });
});

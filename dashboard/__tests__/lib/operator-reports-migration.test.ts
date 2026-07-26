/**
 * Static guard for issue #740 — migration 167 creates the
 * skynet.operator_report_subscriptions and skynet.operator_reports tables
 * the scheduled operator report job and API routes rely on, including the
 * idempotency and retry columns, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '167_operator_reports.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '167_operator_reports.down.sql'), 'utf-8');

describe('migration 167 — scheduled operator reports (#740)', () => {
  it('creates skynet.operator_report_subscriptions', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.operator_report_subscriptions\b/i);
  });

  it('provides every subscription column the report job reads/writes', () => {
    const requiredColumns = [
      'id', 'operator_id', 'email', 'schedule', 'day_of_month',
      'sla_target_percent', 'enabled', 'created_at', 'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('references the operator registry with cascade delete', () => {
    expect(upSql).toMatch(/REFERENCES\s+skynet\.operators\s*\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/i);
  });

  it('keys subscriptions uniquely per (operator, email) for idempotent upserts', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*operator_id\s*,\s*email\s*\)/i);
  });

  it('bounds day_of_month to 1-28 so the schedule exists in every month', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*day_of_month\s+BETWEEN\s+1\s+AND\s+28\s*\)/i);
  });

  it('creates skynet.operator_reports holding the rendered PDF and summary', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.operator_reports\b/i);
    expect(upSql).toMatch(/summary\s+JSONB\s+NOT\s+NULL/i);
    expect(upSql).toMatch(/pdf\s+BYTEA\s+NOT\s+NULL/i);
  });

  it('tracks delivery status, attempts and last_error for the retry loop', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*status\s+IN\s*\(\s*'generated'\s*,\s*'sent'\s*,\s*'failed'\s*\)\s*\)/i);
    expect(upSql).toMatch(/attempts\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0/i);
    expect(upSql).toContain('last_error');
    expect(upSql).toContain('delivered_at');
  });

  it('keys reports uniquely per (subscription, period) for idempotent generation', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*subscription_id\s*,\s*period_start\s*,\s*period_end\s*\)/i);
  });

  it('indexes pending deliveries for the retry sweep', () => {
    expect(upSql).toMatch(/idx_operator_reports_retry/i);
  });

  it('ships a paired down migration that drops both tables', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.operator_reports/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.operator_report_subscriptions/i);
  });
});

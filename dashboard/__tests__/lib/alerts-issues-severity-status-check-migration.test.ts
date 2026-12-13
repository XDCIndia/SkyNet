/**
 * Static guard for migration 223 — CHECK constraints on
 * skynet.alerts.severity, skynet.alerts.status, and skynet.issues.severity
 * (#808). Modeled on __tests__/lib/core-indexes-migration.test.ts /
 * issues-resolution-note-migration.test.ts: pins the migration's shape,
 * cross-checks the allowed values against what the application code
 * actually writes, and confirms up/down/up is idempotent and paired.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '223_alerts_issues_severity_status_check.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '223_alerts_issues_severity_status_check.down.sql'),
  'utf-8'
);
const schemaSql = fs.readFileSync(
  path.resolve(__dirname, '../../lib/db/schema.sql'),
  'utf-8'
);
const alertEngineSrc = fs.readFileSync(
  path.resolve(__dirname, '../../lib/alert-engine.ts'),
  'utf-8'
);
const alertsActiveRouteSrc = fs.readFileSync(
  path.resolve(__dirname, '../../app/api/v1/alerts/active/route.ts'),
  'utf-8'
);
const issuesReportRouteSrc = fs.readFileSync(
  path.resolve(__dirname, '../../app/api/v1/issues/report/route.ts'),
  'utf-8'
);

describe('migration 223 — alerts/issues severity+status CHECK constraints', () => {
  it('does not reuse an existing migration id', () => {
    const ids = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.up.sql'))
      .map((f) => f.split('_')[0]);
    const occurrences = ids.filter((id) => id === '223');
    expect(
      occurrences.length,
      'migration id 223 must be unique — duplicate ids have caused production incidents (#778, #774, #228)'
    ).toBe(1);
  });

  it('guards every ADD CONSTRAINT with an existence check (CHECK has no IF NOT EXISTS)', () => {
    expect(upSql).toMatch(/IF NOT EXISTS\s*\(\s*SELECT 1 FROM pg_constraint WHERE conname = 'alerts_severity_check'/);
    expect(upSql).toMatch(/IF NOT EXISTS\s*\(\s*SELECT 1 FROM pg_constraint WHERE conname = 'alerts_status_check'/);
    expect(upSql).toMatch(/IF NOT EXISTS\s*\(\s*SELECT 1 FROM pg_constraint WHERE conname = 'issues_severity_check'/);
  });

  // The alerts severity/status enum matches lib/alert-engine.ts's
  // AlertSeverity type and the acknowledge/resolve status values the PATCH
  // route writes — union of code-written values and the production values
  // found on 2026-07-28 (critical/warning; active/resolved).
  it("constrains alerts.severity to the code's AlertSeverity union", () => {
    expect(alertEngineSrc).toContain(
      "export type AlertSeverity = 'critical' | 'warning' | 'info';"
    );
    expect(upSql).toMatch(
      /CHECK \(severity IN \('critical', 'warning', 'info'\)\)/
    );
  });

  it("constrains alerts.status to the values the acknowledge/resolve route writes", () => {
    expect(alertsActiveRouteSrc).toMatch(/status = 'acknowledged'/);
    expect(alertsActiveRouteSrc).toMatch(/status = 'resolved'/);
    expect(upSql).toMatch(
      /CHECK \(status IN \('active', 'acknowledged', 'resolved'\)\)/
    );
  });

  // #808 explicitly warns against reusing the alerts 3-value severity enum
  // for issues: issues actually uses a 5-level scale, and production has
  // 'high' rows that a narrower constraint would reject outright.
  it("constrains issues.severity to the code's 5-level report schema, not the alerts 3-level enum", () => {
    expect(issuesReportRouteSrc).toContain(
      "severity: z.enum(['critical', 'high', 'medium', 'low', 'info'])"
    );
    expect(upSql).toMatch(
      /CHECK \(severity IN \('critical', 'high', 'medium', 'low', 'info'\)\)/
    );
    // Guard against the issue's own suggested (too-narrow) fix creeping in.
    expect(upSql).not.toMatch(/issues_severity_check[\s\S]{0,80}'critical', 'warning', 'info'/);
  });

  it('accepts every distinct value found in production on 2026-07-28', () => {
    // alerts.severity: critical (497 rows), warning (357 rows)
    // alerts.status:   resolved (553 rows), active (301 rows)
    // issues.severity: high (4 rows)
    const liveAlertSeverities = ['critical', 'warning'];
    const liveAlertStatuses = ['resolved', 'active'];
    const liveIssueSeverities = ['high'];

    const alertSeverityCheck = upSql.match(/CHECK \(severity IN \(([^)]+)\)\)/)![1];
    const alertStatusCheck = upSql.match(/CHECK \(status IN \(([^)]+)\)\)/)![1];
    const issueSeverityMatches = [...upSql.matchAll(/CHECK \(severity IN \(([^)]+)\)\)/g)];
    expect(issueSeverityMatches.length).toBe(2); // alerts_severity_check, issues_severity_check
    const issueSeverityCheck = issueSeverityMatches[1]![1]!;

    for (const v of liveAlertSeverities) expect(alertSeverityCheck).toContain(`'${v}'`);
    for (const v of liveAlertStatuses) expect(alertStatusCheck).toContain(`'${v}'`);
    for (const v of liveIssueSeverities) expect(issueSeverityCheck).toContain(`'${v}'`);
  });

  it('has a paired rollback dropping exactly the constraints it added', () => {
    expect(downSql).toMatch(/DROP CONSTRAINT IF EXISTS alerts_severity_check/);
    expect(downSql).toMatch(/DROP CONSTRAINT IF EXISTS alerts_status_check/);
    expect(downSql).toMatch(/DROP CONSTRAINT IF EXISTS issues_severity_check/);
  });

  it('is reflected in the checked-in schema.sql snapshot', () => {
    const alertsTableMatch = schemaSql.match(
      /CREATE TABLE (?:IF NOT EXISTS )?skynet\.alerts \(([\s\S]*?)\n\);/
    );
    expect(alertsTableMatch, 'skynet.alerts table definition not found in schema.sql').toBeTruthy();
    expect(alertsTableMatch![1]).toMatch(/CONSTRAINT alerts_severity_check CHECK/);
    expect(alertsTableMatch![1]).toMatch(/CONSTRAINT alerts_status_check CHECK/);

    const issuesTableMatch = schemaSql.match(
      /CREATE TABLE (?:IF NOT EXISTS )?skynet\.issues \(([\s\S]*?)\n\);/
    );
    expect(issuesTableMatch, 'skynet.issues table definition not found in schema.sql').toBeTruthy();
    expect(issuesTableMatch![1]).toMatch(/CONSTRAINT issues_severity_check CHECK/);
  });
});

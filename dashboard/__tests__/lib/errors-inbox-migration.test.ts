/**
 * Static guard for migration 184 — errors inbox + dashboard RUM (#692).
 *
 * lib/error-inbox.ts and the /api/v1/errors + /api/v1/rum routes rely on
 * skynet.error_groups / skynet.error_events / skynet.rum_events; this test
 * verifies the migration creates the tables with the constraints the code
 * assumes, and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '184_errors_inbox.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '184_errors_inbox.down.sql'), 'utf-8');

describe('migration 184 — errors inbox + RUM (#692)', () => {
  it('creates skynet.error_groups with a unique fingerprint', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.error_groups\b/i);
    expect(upSql).toMatch(/fingerprint\s+TEXT\s+NOT\s+NULL/i);
    expect(upSql).toMatch(/CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.error_groups\s*\(\s*fingerprint\s*\)/i);
  });

  it('constrains group level and status to the values the code writes', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*level\s+IN\s*\(\s*'fatal'\s*,\s*'error'\s*,\s*'warning'\s*,\s*'info'\s*\)/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*status\s+IN\s*\(\s*'open'\s*,\s*'resolved'\s*,\s*'ignored'\s*\)/i);
  });

  it('indexes the inbox listing (status, most recently seen first)', () => {
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.error_groups\s*\(\s*status\s*,\s*last_seen_at\s+DESC\s*\)/i);
  });

  it('creates skynet.error_events keyed to groups with cascade delete', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.error_events\b/i);
    expect(upSql).toMatch(/group_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+skynet\.error_groups\(id\)\s+ON\s+DELETE\s+CASCADE/i);
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.error_events\s*\(\s*group_id\s*,\s*occurred_at\s+DESC\s*\)/i);
  });

  it('creates skynet.rum_events constrained to the web-vitals metrics', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.rum_events\b/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*metric\s+IN\s*\(\s*'CLS'\s*,\s*'FCP'\s*,\s*'FID'\s*,\s*'INP'\s*,\s*'LCP'\s*,\s*'TTFB'\s*\)/i);
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.rum_events\s*\(\s*page\s*,\s*metric\s*,\s*occurred_at\s+DESC\s*\)/i);
  });

  it('ships a paired down migration that drops all three tables', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.rum_events\b/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.error_events\b/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.error_groups\b/i);
  });
});

/**
 * Static guard for migration 210 — blast broadcast delivery tracking (#499).
 *
 * lib/blast.ts relies on skynet.broadcasts.sent_at and the
 * skynet.broadcast_deliveries table (one row per broadcast × node × channel,
 * status enum pending/sent/failed/acked, idempotent fan-out via the unique
 * constraint), so this test pins the schema shape and the paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '210_blast_broadcasts.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '210_blast_broadcasts.down.sql'), 'utf-8');

describe('migration 210 — blast broadcast deliveries (#499)', () => {
  it('adds sent_at to skynet.broadcasts', () => {
    expect(upSql).toMatch(/ALTER\s+TABLE\s+skynet\.broadcasts/i);
    expect(upSql).toMatch(/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+sent_at\s+TIMESTAMPTZ/i);
  });

  it('creates skynet.broadcast_deliveries with the status enum', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.broadcast_deliveries/i);
    expect(upSql).toMatch(/broadcast_id\s+INTEGER\s+NOT\s+NULL\s+REFERENCES\s+skynet\.broadcasts\(id\)/i);
    expect(upSql).toMatch(/node_id\s+UUID\s+NOT\s+NULL\s+REFERENCES\s+skynet\.nodes\(id\)/i);
    expect(upSql).toMatch(/channel_type\s+VARCHAR\(20\)\s+NOT\s+NULL/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*status\s+IN\s*\(\s*'pending'\s*,\s*'sent'\s*,\s*'failed'\s*,\s*'acked'\s*\)/i);
    expect(upSql).toMatch(/attempts\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0/i);
    expect(upSql).toContain('last_error');
  });

  it('enforces one row per (broadcast, node, channel) for idempotent fan-out', () => {
    expect(upSql).toMatch(
      /UNIQUE\s*\(\s*broadcast_id\s*,\s*node_id\s*,\s*channel_type\s*\)/i
    );
  });

  it('indexes the dashboard lookup and the retry sweep', () => {
    expect(upSql).toMatch(/idx_broadcast_deliveries_broadcast/i);
    expect(upSql).toMatch(/idx_broadcast_deliveries_retry/i);
    expect(upSql).toMatch(/WHERE\s+status\s*=\s*'failed'/i);
  });

  it('registers itself in skynet.migrations', () => {
    expect(upSql).toContain("'210_blast_broadcasts'");
  });

  it('ships a down migration that reverts the table, column, and registration', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.broadcast_deliveries/i);
    expect(downSql).toMatch(/DROP\s+COLUMN\s+IF\s+EXISTS\s+sent_at/i);
    expect(downSql).toContain("'210_blast_broadcasts'");
  });
});

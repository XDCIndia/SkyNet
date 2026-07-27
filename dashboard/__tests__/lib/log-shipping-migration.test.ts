/**
 * Static guard for issue #700 — migration 185 extends skynet.node_logs with
 * the agent-side columns the log ingest route writes (logged_at, source)
 * plus the level index the fleet log search filters on, and provides a
 * paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '185_node_log_shipping.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '185_node_log_shipping.down.sql'), 'utf-8');

describe('migration 185 — node log shipping (#700)', () => {
  it('adds the agent-side logged_at timestamp', () => {
    expect(upSql).toMatch(/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+logged_at\s+TIMESTAMPTZ/i);
  });

  it('adds the tailed-file source column', () => {
    expect(upSql).toMatch(/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+source\s+VARCHAR\(200\)/i);
  });

  it('targets the existing skynet.node_logs table (migration 126)', () => {
    expect(upSql).toMatch(/ALTER\s+TABLE\s+skynet\.node_logs/i);
    expect(upSql).not.toMatch(/CREATE\s+TABLE/i);
  });

  it('indexes the level filter used by fleet log search', () => {
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_node_logs_level_collected/i);
    expect(upSql).toMatch(/\(level,\s*collected_at\s+DESC\)/i);
  });

  it('provides a rollback for the index and both columns', () => {
    expect(downSql).toMatch(/DROP\s+INDEX\s+IF\s+EXISTS\s+skynet\.idx_node_logs_level_collected/i);
    expect(downSql).toMatch(/DROP\s+COLUMN\s+IF\s+EXISTS\s+source/i);
    expect(downSql).toMatch(/DROP\s+COLUMN\s+IF\s+EXISTS\s+logged_at/i);
  });
});

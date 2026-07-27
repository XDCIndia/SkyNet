/**
 * Static guard for migration 176 — agent-executable runbook playbooks (#751).
 *
 * services/runbook-engine.ts relies on skynet.runbooks.blast_radius /
 * source_script, skynet.runbook_runs.pending_params and the 'rolled_back'
 * terminal status (plus rolled_back_by/at); migration 033 predates those
 * #751 additions, so this test verifies 176 closes the schema gap and
 * ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '176_runbook_playbooks.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '176_runbook_playbooks.down.sql'), 'utf-8');

describe('migration 176 — runbook playbooks (#751)', () => {
  it('adds blast_radius and source_script to skynet.runbooks', () => {
    expect(upSql).toMatch(/ALTER\s+TABLE\s+skynet\.runbooks/i);
    expect(upSql).toMatch(/blast_radius\s+VARCHAR\(10\)\s+NOT\s+NULL\s+DEFAULT\s+'node'/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*blast_radius\s+IN\s*\(\s*'node'\s*,\s*'service'\s*,\s*'network'\s*\)/i);
    expect(upSql).toContain('source_script');
  });

  it('adds pending_params and the rollback audit columns to skynet.runbook_runs', () => {
    expect(upSql).toMatch(/ALTER\s+TABLE\s+skynet\.runbook_runs/i);
    expect(upSql).toMatch(/pending_params\s+JSONB/i);
    expect(upSql).toContain('rolled_back_by');
    expect(upSql).toContain('rolled_back_at');
  });

  it("extends the run status CHECK with 'rolled_back'", () => {
    expect(upSql).toMatch(/DROP\s+CONSTRAINT\s+IF\s+EXISTS\s+runbook_runs_status_check/i);
    expect(upSql).toMatch(/'rejected'\s*,\s*'rolled_back'/i);
  });

  it('ships a down migration that reverts columns and the status CHECK', () => {
    expect(downSql).toMatch(/DROP\s+COLUMN\s+IF\s+EXISTS\s+pending_params/i);
    expect(downSql).toMatch(/DROP\s+COLUMN\s+IF\s+EXISTS\s+blast_radius/i);
    expect(downSql).toMatch(/SET\s+status\s*=\s*'completed'\s+WHERE\s+status\s*=\s*'rolled_back'/i);
    expect(downSql).not.toContain("'rolled_back',");
  });
});

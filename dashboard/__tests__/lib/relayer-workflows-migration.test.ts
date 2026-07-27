/**
 * Static guard for issue #707 — migration 179 creates the
 * skynet.relayer_workflows registry and skynet.relayer_workflow_executions
 * audit table the /api/v1/relayer-workflows routes and the alert-engine
 * trigger path rely on, with the mode/status/address constraints the
 * executor assumes, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '179_relayer_workflows.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '179_relayer_workflows.down.sql'),
  'utf-8'
);

describe('migration 179 — relayer workflow tables (#707)', () => {
  it('creates both tables', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.relayer_workflows\b/i
    );
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.relayer_workflow_executions\b/i
    );
  });

  it('provides every column read or written by the executor', () => {
    const workflowColumns = [
      'name',
      'enabled',
      'trigger_rule_types',
      'min_severity',
      'action',
      'chain_id',
      'target_address',
      'actor_address',
      'param_address',
      'param_role',
      'mode',
      'relayer_url',
      'cooldown_minutes',
      'notes',
      'last_triggered_at',
      'trigger_count',
    ];
    for (const column of workflowColumns) {
      expect(upSql, `missing workflow column ${column}`).toContain(column);
    }
    const executionColumns = [
      'workflow_id',
      'alert_id',
      'trigger_source',
      'calldata',
      'status',
      'tx_hash',
      'revert_reason',
      'relayer_response',
      'completed_at',
    ];
    for (const column of executionColumns) {
      expect(upSql, `missing execution column ${column}`).toContain(column);
    }
  });

  it('constrains modes, severities, statuses and the action catalogue', () => {
    expect(upSql).toMatch(/mode\s+IN\s*\('dry_run',\s*'live'\)/i);
    expect(upSql).toMatch(/min_severity\s+IN\s*\('info',\s*'warning',\s*'critical'\)/i);
    expect(upSql).toMatch(
      /status\s+IN\s*\('pending',\s*'simulated',\s*'reverted',\s*'dispatched',\s*'failed'\)/i
    );
    expect(upSql).toMatch(
      /action\s+IN\s*\('pause',\s*'unpause',\s*'blacklist',\s*'unblacklist',\s*'grant_role',\s*'revoke_role'\)/i
    );
    expect(upSql).toMatch(/trigger_source\s+IN\s*\('alert',\s*'manual'\)/i);
  });

  it('constrains addresses and the role, and fails closed on live without a relayer', () => {
    expect(upSql).toMatch(/target_address\s*~\s*'\^0x\[0-9a-fA-F\]\{40\}\$'/i);
    expect(upSql).toMatch(/actor_address\s*~\s*'\^0x\[0-9a-fA-F\]\{40\}\$'/i);
    expect(upSql).toMatch(/param_role\s+IS\s+NULL\s+OR\s+param_role\s*~\s*'\^0x\[0-9a-fA-F\]\{64\}\$'/i);
    expect(upSql).toMatch(/mode\s*=\s*'dry_run'\s+OR\s+relayer_url\s+IS\s+NOT\s+NULL/i);
  });

  it('starts every workflow disabled in dry-run mode', () => {
    expect(upSql).toMatch(/enabled\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+FALSE/i);
    expect(upSql).toMatch(/mode\s+VARCHAR\(10\)\s+NOT\s+NULL\s+DEFAULT\s+'dry_run'/i);
  });

  it('ships a paired down migration that drops both tables', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.relayer_workflow_executions/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.relayer_workflows/i);
  });
});

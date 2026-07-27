/**
 * Static guard for issue #742 — migration 177 creates the
 * skynet.security_response_drills storage the /api/v1/security-drills routes
 * and runSecurityDrill() rely on, with the action/status/address constraints
 * the encoder and row mapper assume, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '177_security_response_drills.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '177_security_response_drills.down.sql'),
  'utf-8'
);

describe('migration 177 — security_response_drills table (#742)', () => {
  it('creates skynet.security_response_drills', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.security_response_drills\b/i
    );
  });

  it('provides every column read or written by the drill runner', () => {
    const requiredColumns = [
      'name',
      'action',
      'chain_id',
      'target_address',
      'actor_address',
      'param_address',
      'param_role',
      'rehearsal_rpc_url',
      'notes',
      'status',
      'revert_reason',
      'gas_estimate',
      'block_number',
      'executed_at',
      'executed_by',
      'last_error',
      'run_count',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('constrains the action catalogue and drill status', () => {
    expect(upSql).toMatch(
      /action\s+IN\s*\('pause',\s*'unpause',\s*'blacklist',\s*'unblacklist',\s*'grant_role',\s*'revoke_role'\)/i
    );
    expect(upSql).toMatch(
      /status\s+IN\s*\('pending',\s*'passed',\s*'reverted',\s*'failed'\)/i
    );
  });

  it('constrains addresses, the role and the chain id', () => {
    expect(upSql).toMatch(/target_address\s*~\s*'\^0x\[0-9a-fA-F\]\{40\}\$'/i);
    expect(upSql).toMatch(/actor_address\s*~\s*'\^0x\[0-9a-fA-F\]\{40\}\$'/i);
    expect(upSql).toMatch(/param_role\s+IS\s+NULL\s+OR\s+param_role\s*~\s*'\^0x\[0-9a-fA-F\]\{64\}\$'/i);
    expect(upSql).toMatch(/chain_id\s*>=\s*1/i);
  });

  it('starts every drill pending with zero runs', () => {
    expect(upSql).toMatch(/status\s+VARCHAR\(16\)\s+NOT\s+NULL\s+DEFAULT\s+'pending'/i);
    expect(upSql).toMatch(/run_count\s+INT\s+NOT\s+NULL\s+DEFAULT\s+0/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.security_response_drills/i);
  });
});

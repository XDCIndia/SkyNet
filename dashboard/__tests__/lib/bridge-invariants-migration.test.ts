/**
 * Static guard for issue #747 — migration 144 creates the
 * skynet.bridge_watches storage the invariant poller and the
 * /api/v1/bridges route rely on, with the dedup index behind the
 * insert's ON CONFLICT clause, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '144_bridge_invariants.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '144_bridge_invariants.down.sql'), 'utf-8');

describe('migration 144 — bridge_watches table (#747)', () => {
  it('creates skynet.bridge_watches', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.bridge_watches\b/i
    );
  });

  it('provides every column read or written by the poller', () => {
    const requiredColumns = [
      'label',
      'asset',
      'lock_chain_id',
      'lock_address',
      'lock_calldata',
      'mint_chain_id',
      'mint_address',
      'mint_calldata',
      'tolerance_pct',
      'severity',
      'is_active',
      'last_locked',
      'last_minted',
      'last_ratio',
      'last_checked_at',
      'last_error',
      'consecutive_failures',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('adds the dedup index behind the route ON CONFLICT clause', () => {
    expect(upSql).toMatch(
      /lock_chain_id\s*,\s*lower\(lock_address\)\s*,\s*mint_chain_id\s*,\s*lower\(mint_address\)/i
    );
  });

  it('constrains addresses, selectors, severity and the tolerance band', () => {
    expect(upSql).toMatch(/severity\s+IN\s*\('critical',\s*'warning',\s*'info'\)/i);
    expect(upSql).toMatch(/tolerance_pct\s*>=\s*0\s+AND\s+tolerance_pct\s*<=\s*100/i);
    expect(upSql).toMatch(/lock_calldata\s*~\s*'\^0x\[0-9a-fA-F\]\{8\}\$'/i);
    expect(upSql).toMatch(/mint_address\s*~\s*'\^0x\[0-9a-fA-F\]\{40\}\$'/i);
  });

  it('holds full uint256 samples in NUMERIC(78,0) columns', () => {
    expect(upSql).toMatch(/last_locked\s+NUMERIC\(78,0\)/i);
    expect(upSql).toMatch(/last_minted\s+NUMERIC\(78,0\)/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.bridge_watches/i);
  });
});

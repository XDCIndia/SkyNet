/**
 * Static guard for issue #698 — migration 150 creates the
 * skynet.masternode_identities and skynet.masternode_stake_history tables
 * the identity route and delegations route rely on, with the unique
 * constraint behind the snapshot upsert's ON CONFLICT clause, plus a paired
 * rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '150_masternode_identity.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '150_masternode_identity.down.sql'), 'utf-8');

describe('migration 150 — masternode identity + stake history (#698)', () => {
  it('creates skynet.masternode_identities', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.masternode_identities\b/i,
    );
  });

  it('provides every identity column the registry reads/writes', () => {
    const requiredColumns = [
      'address',
      'moniker',
      'avatar_url',
      'website',
      'contact',
      'verified',
      'created_at',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('keys identities by address', () => {
    expect(upSql).toMatch(/address\s+TEXT\s+PRIMARY\s+KEY/i);
  });

  it('defaults verified to false so self-registration lands unverified', () => {
    expect(upSql).toMatch(/verified\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+FALSE/i);
  });

  it('creates skynet.masternode_stake_history', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.masternode_stake_history\b/i,
    );
  });

  it('provides every stake-history column the snapshot writer uses', () => {
    const requiredColumns = [
      'address',
      'epoch',
      'total_stake_xdc',
      'self_stake_xdc',
      'delegated_stake_xdc',
      'voter_count',
      'recorded_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('adds the UNIQUE constraint behind the snapshot ON CONFLICT clause', () => {
    expect(upSql).toMatch(/CONSTRAINT\s+masternode_stake_history_unique/i);
    expect(upSql).toMatch(/UNIQUE\s*\(\s*address\s*,\s*epoch\s*\)/i);
  });

  it('indexes address + epoch for the per-masternode history query', () => {
    expect(upSql).toMatch(/address\s*,\s*epoch\s+DESC/i);
  });

  it('ships a paired down migration that drops both tables', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.masternode_stake_history/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.masternode_identities/i);
  });
});

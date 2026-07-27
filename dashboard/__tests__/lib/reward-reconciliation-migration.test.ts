/**
 * Static guard for issue #741 — migration 175 creates the
 * skynet.reward_payout_audits table that the voter reward distribution audit
 * (lib/reward-reconciliation.ts) and the
 * /api/v1/masternodes/[address]/rewards/reconciliation route rely on: one
 * row per (masternode, epoch) audit run, bigint-safe wei columns, the status
 * CHECK constraint, per-voter findings as JSONB, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '175_reward_payout_audits.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '175_reward_payout_audits.down.sql'), 'utf-8');

describe('migration 175 — reward_payout_audits table (#741)', () => {
  it('creates skynet.reward_payout_audits', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.reward_payout_audits\b/i
    );
  });

  it('provides every column written by the audit persistence layer', () => {
    const requiredColumns = [
      'id',
      'address',
      'epoch',
      'checkpoint_block',
      'epoch_reward_wei',
      'voter_pool_wei',
      'owner_share_wei',
      'voters_audited',
      'matched_count',
      'underpaid_count',
      'overpaid_count',
      'missing_count',
      'unexpected_count',
      'total_expected_wei',
      'total_actual_wei',
      'discrepancy_wei',
      'status',
      'findings',
      'audited_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('stores wei amounts in NUMERIC(78,0) columns', () => {
    for (const column of [
      'epoch_reward_wei',
      'voter_pool_wei',
      'owner_share_wei',
      'total_expected_wei',
      'total_actual_wei',
      'discrepancy_wei',
    ]) {
      expect(upSql, `${column} must be NUMERIC(78,0)`).toMatch(
        new RegExp(`${column}\\s+NUMERIC\\(78,0\\)`, 'i')
      );
    }
  });

  it('enforces one audit row per (address, epoch) for idempotent re-audits', () => {
    expect(upSql).toMatch(
      /CONSTRAINT\s+reward_payout_audits_unique\s+UNIQUE\s*\(\s*address\s*,\s*epoch\s*\)/i
    );
  });

  it('constrains status to the audit outcomes', () => {
    expect(upSql).toMatch(
      /CHECK\s*\(\s*status\s+IN\s*\(\s*'matched'\s*,\s*'mismatch'\s*,\s*'incomplete'\s*\)\s*\)/i
    );
  });

  it('stores per-voter findings as JSONB', () => {
    expect(upSql).toMatch(/findings\s+JSONB\s+NOT\s+NULL/i);
  });

  it('indexes (address, epoch) for the history query and flags non-matched audits', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX[\s\S]*ON\s+skynet\.reward_payout_audits\s*\(\s*address\s*,\s*epoch\s+DESC\s*\)/i
    );
    expect(upSql).toMatch(
      /CREATE\s+INDEX[\s\S]*ON\s+skynet\.reward_payout_audits\s*\(\s*status\s*\)/i
    );
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.reward_payout_audits/i);
  });
});

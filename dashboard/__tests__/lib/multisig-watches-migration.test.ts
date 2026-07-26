/**
 * Static guard for issue #760 — migration 161 creates the storage the
 * MultisigWatchPoller and the /api/v1/multisig-watches route rely on: the
 * multisig_watches watchlist with per-watch staleness/liveness thresholds,
 * the multisig_queued_txs open-queue tracker with one-shot stale-alert
 * dedup, the multisig_signers liveness registry, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '161_multisig_watches.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '161_multisig_watches.down.sql'), 'utf-8');

describe('migration 161 — multisig watch tables (#760)', () => {
  it('creates skynet.multisig_watches with every column the poller and API use', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.multisig_watches\b/i);
    const requiredColumns = [
      'safe_address',
      'label',
      'chain_id',
      'stale_after_seconds',
      'signer_inactive_after_seconds',
      'severity',
      'is_active',
      'last_checked_block',
      'last_error',
      'consecutive_failures',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('bounds the thresholds so they cannot page on routine Safe operations', () => {
    expect(upSql).toMatch(/stale_after_seconds\s*>=\s*3600/);
    expect(upSql).toMatch(/signer_inactive_after_seconds\s*>=\s*86400/);
  });

  it('adds the (chain, safe) dedup index behind ON CONFLICT', () => {
    expect(upSql).toMatch(
      /UNIQUE\s+INDEX[\s\S]*ON\s+skynet\.multisig_watches\s*\(chain_id\s*,\s*lower\(safe_address\)\)/i
    );
  });

  it('creates the queued-tx tracker with one-shot stale-alert dedup', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.multisig_queued_txs\b/i);
    for (const column of ['watch_id', 'safe_tx_hash', 'first_seen_at', 'executed_at', 'stale_alerted_at']) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
    expect(upSql).toMatch(
      /UNIQUE\s+INDEX[\s\S]*ON\s+skynet\.multisig_queued_txs\s*\(watch_id\s*,\s*lower\(safe_tx_hash\)\)/i
    );
    // queue rows disappear with the watch
    expect(upSql).toMatch(/ON\s+DELETE\s+CASCADE/i);
  });

  it('creates the signer liveness registry with one-shot inactive-alert dedup', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.multisig_signers\b/i);
    for (const column of ['watch_id', 'signer_address', 'first_seen_at', 'last_active_at', 'inactive_alerted_at']) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
    expect(upSql).toMatch(
      /UNIQUE\s+INDEX[\s\S]*ON\s+skynet\.multisig_signers\s*\(watch_id\s*,\s*lower\(signer_address\)\)/i
    );
  });

  it('ships a paired down migration that drops all three tables', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.multisig_signers/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.multisig_queued_txs/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.multisig_watches/i);
  });
});

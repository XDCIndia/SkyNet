/**
 * Static guard for issue #737 — migration 165 creates the
 * skynet.failover_pairs registry and skynet.failover_events storage the
 * monitor and the /api/v1/masternodes/failover-pairs + failover-events
 * routes rely on, with the partial unique indexes behind the inserts'
 * ON CONFLICT clauses, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '165_failover_pairs.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '165_failover_pairs.down.sql'), 'utf-8');

describe('migration 165 — failover pair monitoring tables (#737)', () => {
  it('creates skynet.failover_pairs with one pair per masternode identity', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.failover_pairs\b/i);
    expect(upSql).toMatch(/masternode\s+VARCHAR\(42\)\s+NOT\s+NULL\s+UNIQUE/i);
  });

  it('provides every pair column written by the monitor', () => {
    const requiredColumns = [
      'primary_node',
      'standby_node',
      'label',
      'enabled',
      'detection_window_secs',
      'monitor_state',
      'created_at',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('rejects pairs pointing at the same node twice', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*primary_node\s*<>\s*standby_node\s*\)/i);
  });

  it('creates skynet.failover_events with every column written by the monitor', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.failover_events\b/i);
    const requiredColumns = [
      'pair_id',
      'masternode',
      'event_type',
      'from_node',
      'to_node',
      'from_last_signed_at',
      'to_first_signed_at',
      'ttr_seconds',
      'overlap_started_at',
      'detected_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('adds the partial unique indexes behind the monitor ON CONFLICT clauses', () => {
    expect(upSql).toMatch(
      /UNIQUE\s+INDEX[\s\S]*\(pair_id\s*,\s*overlap_started_at\)[\s\S]*event_type\s*=\s*'concurrent_signing'/i,
    );
    expect(upSql).toMatch(
      /UNIQUE\s+INDEX[\s\S]*\(pair_id\s*,\s*from_node\s*,\s*to_node\s*,\s*to_first_signed_at\)[\s\S]*event_type\s*=\s*'failover'/i,
    );
  });

  it('cascades event deletion when a pair is removed', () => {
    expect(upSql).toMatch(/REFERENCES\s+skynet\.failover_pairs\(id\)\s+ON\s+DELETE\s+CASCADE/i);
  });

  it('indexes masternode for the failover-history query', () => {
    expect(upSql).toMatch(/masternode\s*,\s*detected_at\s+DESC/i);
  });

  it('ships a paired down migration that drops both tables', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.failover_events/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.failover_pairs/i);
  });
});

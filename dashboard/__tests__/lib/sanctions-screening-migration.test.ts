/**
 * Static guard for issue #669 — migration 203 creates the
 * skynet.sanctions_screening_matches and skynet.sanctions_screening_runs
 * tables that lib/sanctions-screening.ts, the
 * /api/v1/security/sanctions-screening route and the decentralization-panel
 * transparency stat rely on: typed observation-kind + severity checks, a
 * deterministic upsert key (empty-string node_id sentinel for validator-set
 * matches), a partial active-matches index, a run-history table keyed for
 * latest-first reads, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '203_sanctions_screening.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '203_sanctions_screening.down.sql'), 'utf-8');

describe('migration 203 — sanctions screening (#669)', () => {
  it('creates skynet.sanctions_screening_matches', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.sanctions_screening_matches\b/i
    );
  });

  it('provides every column the scanner writes', () => {
    const requiredColumns = [
      'id',
      'address',
      'observation_kind',
      'severity',
      'source',
      'list_entry',
      'node_id',
      'label',
      'first_seen_at',
      'last_seen_at',
      'resolved_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('restricts observation_kind / severity to the known vocabularies', () => {
    expect(upSql).toMatch(
      /CHECK\s*\(\s*observation_kind\s+IN\s*\(\s*'validator_coinbase'\s*,\s*'validator_owner'\s*,\s*'peer_coinbase'\s*\)\s*\)/i
    );
    expect(upSql).toMatch(/CHECK\s*\(\s*severity\s+IN\s*\(\s*'critical'\s*,\s*'warning'\s*\)\s*\)/i);
  });

  it('has the deterministic upsert key used by ON CONFLICT (node_id never NULL)', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*address\s*,\s*observation_kind\s*,\s*node_id\s*\)/i);
    expect(upSql).toMatch(/node_id\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+''/i);
  });

  it('indexes active matches for the API and the stale-match sweep', () => {
    expect(upSql).toMatch(/idx_sanctions_screening_matches_active/i);
    expect(upSql).toMatch(/WHERE\s+resolved_at\s+IS\s+NULL/i);
  });

  it('creates the run-history table powering the transparency stat', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.sanctions_screening_runs\b/i
    );
    for (const column of ['screened_at', 'addresses_screened', 'list_entries', 'flagged_count', 'flagged_validator_count']) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
    expect(upSql).toMatch(/idx_sanctions_screening_runs_recent/i);
  });

  it('ships a paired rollback that drops both tables', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.sanctions_screening_matches/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.sanctions_screening_runs/i);
  });
});

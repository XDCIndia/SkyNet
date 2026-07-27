/**
 * Static guard for issue #687 — migration 192 creates the
 * skynet.threat_intel_matches table that lib/threat-intel.ts and the
 * /api/v1/security/threat-intel route rely on: typed indicator + severity
 * + observation-kind checks, a deterministic upsert key (empty-string
 * node_id sentinel for fleet-level matches), a partial active-matches
 * index, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '192_threat_intel.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '192_threat_intel.down.sql'), 'utf-8');

describe('migration 192 — threat_intel_matches (#687)', () => {
  it('creates skynet.threat_intel_matches', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.threat_intel_matches\b/i
    );
  });

  it('provides every column the scanner writes', () => {
    const requiredColumns = [
      'id',
      'ioc_type',
      'ioc_value',
      'severity',
      'source',
      'description',
      'observation_kind',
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

  it('restricts ioc_type / severity / observation_kind to the known vocabularies', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*ioc_type\s+IN\s*\(\s*'ipv4'\s*,\s*'domain'\s*,\s*'address'\s*\)\s*\)/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*severity\s+IN\s*\(\s*'critical'\s*,\s*'warning'\s*\)\s*\)/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*observation_kind\s+IN\s*\(\s*'peer_ip'\s*,\s*'watched_address'\s*\)\s*\)/i);
  });

  it('has the deterministic upsert key used by ON CONFLICT (node_id never NULL)', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*ioc_type\s*,\s*ioc_value\s*,\s*observation_kind\s*,\s*node_id\s*\)/i);
    expect(upSql).toMatch(/node_id\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+''/i);
  });

  it('indexes active matches for the API and the stale-match sweep', () => {
    expect(upSql).toMatch(/idx_threat_intel_matches_active/i);
    expect(upSql).toMatch(/WHERE\s+resolved_at\s+IS\s+NULL/i);
  });

  it('ships a paired rollback that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.threat_intel_matches/i);
  });
});

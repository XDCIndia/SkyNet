/**
 * Static guard for issue #736 — migration 145 creates the
 * skynet.equivocation_events storage the detector and the
 * /api/v1/masternodes/equivocations route rely on, with the unique
 * constraint behind the insert's ON CONFLICT clause, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '145_equivocation_events.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '145_equivocation_events.down.sql'), 'utf-8');

describe('migration 145 — equivocation_events table (#736)', () => {
  it('creates skynet.equivocation_events', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.equivocation_events\b/i
    );
  });

  it('provides every column written by the detector', () => {
    const requiredColumns = [
      'masternode',
      'block_number',
      'round_number',
      'block_hash_a',
      'block_hash_b',
      'severity',
      'detected_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('adds the UNIQUE constraint behind the detector ON CONFLICT clause', () => {
    expect(upSql).toMatch(/CONSTRAINT\s+equivocation_events_unique/i);
    expect(upSql).toMatch(
      /UNIQUE\s*\(\s*masternode\s*,\s*block_number\s*,\s*block_hash_a\s*,\s*block_hash_b\s*\)/i
    );
  });

  it('indexes masternode for the masternode-detail query', () => {
    expect(upSql).toMatch(/masternode\s*,\s*detected_at\s+DESC/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.equivocation_events/i);
  });
});

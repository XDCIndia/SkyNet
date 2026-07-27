/**
 * Static guard for issue #744 — migration 178 creates the
 * skynet.sandwich_attacks storage the detector and the
 * /api/v1/security/sandwich-attacks route rely on, with the unique
 * constraint behind the insert's ON CONFLICT clause, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '178_sandwich_attacks.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '178_sandwich_attacks.down.sql'), 'utf-8');

describe('migration 178 — sandwich_attacks table (#744)', () => {
  it('creates skynet.sandwich_attacks', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.sandwich_attacks\b/i
    );
  });

  it('provides every column written by the detector', () => {
    const requiredColumns = [
      'attacker',
      'victim',
      'block_number',
      'frontrun_tx_hash',
      'victim_tx_hash',
      'backrun_tx_hash',
      'pair_key',
      'confidence',
      'severity',
      'details',
      'detected_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('bounds confidence to the 0-100 heuristic score range', () => {
    expect(upSql).toMatch(/confidence\s+INTEGER/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*confidence\s+BETWEEN\s+0\s+AND\s+100\s*\)/i);
  });

  it('constrains severity to the two detector levels', () => {
    expect(upSql).toMatch(/critical/);
    expect(upSql).toMatch(/warning/);
  });

  it('adds the UNIQUE constraint behind the detector ON CONFLICT clause', () => {
    expect(upSql).toMatch(/CONSTRAINT\s+sandwich_attacks_unique/i);
    expect(upSql).toMatch(
      /UNIQUE\s*\(\s*block_number\s*,\s*frontrun_tx_hash\s*,\s*victim_tx_hash\s*,\s*backrun_tx_hash\s*\)/i
    );
  });

  it('indexes attacker for the attacker-detail query', () => {
    expect(upSql).toMatch(/attacker\s*,\s*detected_at\s+DESC/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.sandwich_attacks/i);
  });
});

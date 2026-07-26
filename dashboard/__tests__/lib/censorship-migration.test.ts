/**
 * Static guard for issue #739 — migration 170 creates the
 * skynet.censorship_events storage the detector and the
 * /api/v1/masternodes/censorship route rely on, with the unique
 * constraint behind the insert's ON CONFLICT clause, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '170_censorship_events.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '170_censorship_events.down.sql'), 'utf-8');

describe('migration 170 — censorship_events table (#739)', () => {
  it('creates skynet.censorship_events', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.censorship_events\b/i
    );
  });

  it('provides every column written by the detector', () => {
    const requiredColumns = [
      'masternode',
      'block_number',
      'event_type',
      'tx_hash',
      'severity',
      'details',
      'detected_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('constrains event_type to the three detector evidence types', () => {
    expect(upSql).toMatch(/ordering_deviation/);
    expect(upSql).toMatch(/self_insertion/);
    expect(upSql).toMatch(/censorship/);
  });

  it('adds the UNIQUE constraint behind the detector ON CONFLICT clause', () => {
    expect(upSql).toMatch(/CONSTRAINT\s+censorship_events_unique/i);
    expect(upSql).toMatch(
      /UNIQUE\s*\(\s*masternode\s*,\s*block_number\s*,\s*event_type\s*,\s*tx_hash\s*\)/i
    );
  });

  it('indexes masternode for the masternode-detail query', () => {
    expect(upSql).toMatch(/masternode\s*,\s*detected_at\s+DESC/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.censorship_events/i);
  });
});

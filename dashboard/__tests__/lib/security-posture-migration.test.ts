/**
 * Static guard for issue #706 — migration 183 creates the
 * skynet.network_security_posture snapshot table the
 * /api/v1/security/posture route writes each evaluation to and reads the
 * score history from, with the score/tier constraints the public payload
 * promises, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '183_security_posture.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '183_security_posture.down.sql'),
  'utf-8'
);

describe('migration 183 — network_security_posture table (#706)', () => {
  it('creates skynet.network_security_posture', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.network_security_posture\b/i
    );
  });

  it('provides every column read or written by the posture route', () => {
    const requiredColumns = [
      'score',
      'tier',
      'total_nodes',
      'components',
      'signals',
      'computed_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('keeps score within 0-100 while allowing NULL for an empty fleet', () => {
    expect(upSql).toMatch(
      /score\s+IS\s+NULL\s+OR\s+\(score\s*>=\s*0\s+AND\s+score\s*<=\s*100\)/i
    );
  });

  it('constrains the tier classification', () => {
    expect(upSql).toMatch(
      /tier\s+IN\s*\('excellent',\s*'good',\s*'fair',\s*'poor',\s*'critical',\s*'unknown'\)/i
    );
  });

  it('indexes the history newest-first', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_network_security_posture_computed/i
    );
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.network_security_posture/i);
  });
});

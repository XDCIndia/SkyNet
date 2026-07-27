/**
 * Static guard for issue #684 — migration 191 creates the
 * skynet.operator_security_assessments table the
 * /api/v1/security/scorecard route writes each submission to and reads the
 * history from, with the score/certified-level constraints the payload
 * promises, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '191_operator_security_scorecard.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '191_operator_security_scorecard.down.sql'),
  'utf-8'
);

describe('migration 191 — operator_security_assessments table (#684)', () => {
  it('creates skynet.operator_security_assessments', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.operator_security_assessments\b/i
    );
  });

  it('provides every column read or written by the scorecard route', () => {
    const requiredColumns = [
      'operator',
      'node_id',
      'answers',
      'score',
      'certified_level',
      'aspect_scores',
      'gaps',
      'notes',
      'submitted_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('keeps score within 0-100', () => {
    expect(upSql).toMatch(/score\s*>=\s*0\s+AND\s+score\s*<=\s*100/i);
  });

  it('constrains the CCSS-style certified level to 0-3', () => {
    expect(upSql).toMatch(/certified_level\s*>=\s*0\s+AND\s+certified_level\s*<=\s*3/i);
  });

  it('indexes the history newest-first', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_operator_security_assessments_submitted/i
    );
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.operator_security_assessments/i);
  });
});

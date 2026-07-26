/**
 * Static guard for issue #750 — migration 136 creates the
 * skynet.block_propagation storage the ingest path and the
 * /api/v1/network/propagation route rely on, with the unique constraint
 * behind the insert's ON CONFLICT clause, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '136_block_propagation.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '136_block_propagation.down.sql'), 'utf-8');

describe('migration 136 — block_propagation table (#750)', () => {
  it('creates skynet.block_propagation', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.block_propagation\b/i
    );
  });

  it('provides every column written by the ingest path', () => {
    const requiredColumns = [
      'node_id',
      'chain_id',
      'block_number',
      'block_hash',
      'sealed_at',
      'received_at',
      'propagation_ms',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('adds UNIQUE(node_id, chain_id, block_number) for the ingest ON CONFLICT clause', () => {
    expect(upSql).toMatch(
      /UNIQUE\s*\(\s*node_id\s*,\s*chain_id\s*,\s*block_number\s*\)/i
    );
  });

  it('indexes (chain_id, block_number) for the heatmap query', () => {
    expect(upSql).toMatch(/chain_id\s*,\s*block_number\s+DESC/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.block_propagation/i);
  });
});

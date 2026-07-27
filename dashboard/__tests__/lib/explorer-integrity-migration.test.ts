/**
 * Static guard for issue #683 — migration 189 creates the
 * skynet.explorer_head_checks / skynet.explorer_integrity_runs storage the
 * ExplorerIntegrityMonitor background job (lib/explorer-integrity.ts) and
 * the /api/v1/explorers/integrity route rely on, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '189_explorer_integrity.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '189_explorer_integrity.down.sql'), 'utf-8');

describe('migration 189 — explorer integrity tables (#683)', () => {
  it('creates skynet.explorer_head_checks', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.explorer_head_checks\b/i
    );
  });

  it('creates skynet.explorer_integrity_runs with an explorer/time index', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.explorer_integrity_runs\b/i
    );
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS/i);
    expect(upSql).toMatch(/\(explorer,\s*checked_at\s+DESC\)/i);
  });

  it('provides every column written by the explorer integrity job', () => {
    const headCheckColumns = [
      'explorer',
      'reference_height',
      'explorer_hash',
      'reference_hash',
      'status',
      'latency_ms',
      'checked_at',
      'last_error',
      'updated_at',
    ];
    const runColumns = [
      'explorer',
      'window_from',
      'window_to',
      'sampled',
      'mismatches',
      'status',
      'details',
      'checked_at',
    ];
    for (const column of [...headCheckColumns, ...runColumns]) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('rolls both tables back', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.explorer_integrity_runs/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.explorer_head_checks/i);
  });
});

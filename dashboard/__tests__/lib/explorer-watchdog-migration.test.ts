/**
 * Static guard for issue #703 — migration 140 creates the
 * skynet.explorer_watchdog / skynet.explorer_watchdog_history storage the
 * ExplorerWatchdog background job (lib/explorer-watchdog.ts) and the
 * /api/v1/explorers route rely on, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '140_explorer_watchdog.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '140_explorer_watchdog.down.sql'), 'utf-8');

describe('migration 140 — explorer watchdog tables (#703)', () => {
  it('creates skynet.explorer_watchdog', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.explorer_watchdog\b/i
    );
  });

  it('creates skynet.explorer_watchdog_history with an explorer/time index', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.explorer_watchdog_history\b/i
    );
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS/i);
    expect(upSql).toMatch(/\(explorer,\s*checked_at\s+DESC\)/i);
  });

  it('provides every column written by the explorer watchdog job', () => {
    const requiredColumns = [
      'explorer',
      'url',
      'reachable',
      'latency_ms',
      'latest_block',
      'chain_tip',
      'lag_blocks',
      'status',
      'checked_at',
      'last_error',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('rolls both tables back', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.explorer_watchdog_history/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.explorer_watchdog/i);
  });
});

/**
 * Static guard for issue #753 — migration 162 creates the
 * skynet.price_feed_sources / skynet.price_deviation_history storage the
 * OracleDeviationMonitor background job (lib/oracle-deviation.ts) and the
 * /api/v1/oracles route rely on, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '162_oracle_deviation.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '162_oracle_deviation.down.sql'), 'utf-8');

describe('migration 162 — oracle deviation tables (#753)', () => {
  it('creates skynet.price_feed_sources keyed by (asset, source)', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.price_feed_sources\b/i
    );
    expect(upSql).toMatch(/PRIMARY\s+KEY\s*\(asset,\s*source\)/i);
  });

  it('creates skynet.price_deviation_history with an asset/time index', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.price_deviation_history\b/i
    );
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS/i);
    expect(upSql).toMatch(/\(asset,\s*checked_at\s+DESC\)/i);
  });

  it('provides every column written by the oracle deviation job', () => {
    const requiredColumns = [
      'asset',
      'source',
      'kind',
      'price',
      'reachable',
      'latency_ms',
      'fetched_at',
      'last_error',
      'updated_at',
      'reference_price',
      'max_deviation_pct',
      'depeg_pct',
      'status',
      'checked_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('constrains the history status values the job writes', () => {
    for (const status of ['ok', 'diverged', 'severely_diverged', 'depegged', 'severely_depegged']) {
      expect(upSql, `missing status ${status}`).toContain(`'${status}'`);
    }
  });

  it('rolls both tables back', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.price_deviation_history/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.price_feed_sources/i);
  });
});

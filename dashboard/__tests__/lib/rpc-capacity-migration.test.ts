/**
 * Static guard for issue #704 — migration 182 creates the
 * skynet.rpc_meter_events storage the /api/v1/network/rpc-capacity ingest
 * and aggregation route relies on, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '182_rpc_capacity_metering.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '182_rpc_capacity_metering.down.sql'), 'utf-8');

describe('migration 182 — RPC capacity metering (#704)', () => {
  it('creates skynet.rpc_meter_events', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.rpc_meter_events\b/i
    );
  });

  it('provides every column written by the ingest route', () => {
    const requiredColumns = [
      'ts',
      'consumer',
      'method',
      'cu',
      'ok',
      'latency_ms',
      'endpoint_url',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('stores CU as a non-null integer charged per event', () => {
    expect(upSql).toMatch(/cu\s+INTEGER\s+NOT\s+NULL/i);
  });

  it('indexes window scans and consumer attribution lookups', () => {
    expect(upSql).toMatch(/idx_rpc_meter_events_ts/i);
    expect(upSql).toMatch(/idx_rpc_meter_events_consumer_ts/i);
  });

  it('drops the table on rollback', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.rpc_meter_events\b/i);
  });
});

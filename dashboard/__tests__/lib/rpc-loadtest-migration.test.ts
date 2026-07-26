/**
 * Static guard for issue #754 — migration 164 creates the
 * skynet.rpc_loadtest_runs table the load-test ingestion/history routes rely
 * on, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '164_rpc_loadtest_runs.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '164_rpc_loadtest_runs.down.sql'), 'utf-8');

describe('migration 164 — rpc load-test runs (#754)', () => {
  it('creates skynet.rpc_loadtest_runs', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.rpc_loadtest_runs\b/i);
  });

  it('provides every column the ingestion route writes', () => {
    const requiredColumns = [
      'id',
      'scenario_id',
      'scenario_version',
      'seed',
      'endpoint_url',
      'region',
      'started_at',
      'duration_ms',
      'total_requests',
      'concurrency',
      'ok_count',
      'error_count',
      'throughput_rps',
      'latency_p50_ms',
      'latency_p95_ms',
      'latency_p99_ms',
      'summary',
      'created_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('pins reproducibility: scenario id + version + seed are NOT NULL', () => {
    expect(upSql).toMatch(/scenario_id\s+TEXT\s+NOT\s+NULL/i);
    expect(upSql).toMatch(/scenario_version\s+INTEGER\s+NOT\s+NULL/i);
    expect(upSql).toMatch(/seed\s+TEXT\s+NOT\s+NULL/i);
  });

  it('stores aggregates as JSONB and guards counters with CHECK constraints', () => {
    expect(upSql).toMatch(/summary\s+JSONB\s+NOT\s+NULL/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*total_requests\s*>=\s*1\s*\)/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*concurrency\s*>=\s*1\s*\)/i);
  });

  it('indexes by scenario and endpoint for the history endpoint', () => {
    expect(upSql).toMatch(/idx_rpc_loadtest_runs_scenario/i);
    expect(upSql).toMatch(/idx_rpc_loadtest_runs_endpoint/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.rpc_loadtest_runs/i);
  });
});

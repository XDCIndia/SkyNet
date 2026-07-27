/**
 * Static guard for issue #685 — migration 190 creates the
 * skynet.ingest_traces table the ethstats ingest server writes sampled/slow/
 * error traces to (and /api/v1/ingest/traces reads back) and the
 * skynet.ingest_audit_findings table the metric-ingest audit writes, with the
 * kind/severity constraints the API promises, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '190_ingest_observability.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '190_ingest_observability.down.sql'),
  'utf-8'
);

describe('migration 190 — ingest_traces table (#685)', () => {
  it('creates skynet.ingest_traces', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.ingest_traces\b/i);
  });

  it('provides every column read or written by the tracing path', () => {
    const requiredColumns = [
      'trace_id',
      'event',
      'node_name',
      'chain_id',
      'started_at',
      'duration_ms',
      'ok',
      'error',
      'spans',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('indexes traces newest-first and per node', () => {
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_ingest_traces_started/i);
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_ingest_traces_node_started/i);
  });
});

describe('migration 190 — ingest_audit_findings table (#685)', () => {
  it('creates skynet.ingest_audit_findings', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.ingest_audit_findings\b/i);
  });

  it('provides every column read or written by the audit path', () => {
    const requiredColumns = [
      'kind',
      'severity',
      'node_id',
      'node_name',
      'title',
      'detail',
      'meta',
      'detected_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('constrains finding kinds to the four audit checks', () => {
    expect(upSql).toMatch(
      /kind\s+IN\s*\('silent_node',\s*'metric_gap',\s*'out_of_order',\s*'cardinality'\)/i
    );
  });

  it('constrains severity to the alert severities', () => {
    expect(upSql).toMatch(/severity\s+IN\s*\('info',\s*'warning',\s*'critical'\)/i);
  });

  it('ships a paired down migration that drops both tables', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.ingest_audit_findings/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.ingest_traces/i);
  });
});

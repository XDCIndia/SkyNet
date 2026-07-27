/**
 * Static guard for migration 214 — re-apply the core indexes that
 * 040_add_indexes.up.sql declared but never landed.
 *
 * Verified against a live database on 2026-07-27: all 15 indexes declared in
 * migration 040 were absent from pg_indexes. The missing idx_metrics_node_time
 * made the /stats backing views take ~50s on a 113-node fleet (113 sequential
 * scans of 3.5M node_metrics rows), and the missing idx_api_keys_key puts a
 * seq scan on the authentication hot path.
 *
 * This test pins the repair to 040's declared set so the two can't drift apart
 * again.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const legacySql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '040_add_indexes.up.sql'),
  'utf-8'
);
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '214_reapply_missing_core_indexes.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '214_reapply_missing_core_indexes.down.sql'),
  'utf-8'
);

/** Strips `--` line comments so assertions inspect statements, not prose. */
function statementsOnly(sql: string): string {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
}

/** Index names a migration creates, in file order. */
function createdIndexes(sql: string): string[] {
  return [
    ...sql.matchAll(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)/gi),
  ]
    .map((m) => m[1])
    .filter((n): n is string => typeof n === 'string');
}

describe('migration 214 — re-apply missing core indexes', () => {
  it('re-creates every index migration 040 declared', () => {
    const legacy = new Set(createdIndexes(legacySql));
    const repaired = new Set(createdIndexes(upSql));
    const missing = [...legacy].filter((idx) => !repaired.has(idx));
    expect(
      missing,
      `migration 040 declares index(es) ${JSON.stringify(missing)} that 214 does ` +
        'not re-create. 040 never applied on live databases, so anything it ' +
        'declares must be repeated here.'
    ).toEqual([]);
  });

  it('creates the index that fixes the ~50s /stats view scan', () => {
    // The "latest metrics per node" LATERAL in v_stats_nodes / v_stats_network
    // needs (node_id, collected_at DESC) to avoid a seq scan per node.
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_metrics_node_time\s+ON\s+skynet\.node_metrics\(node_id,\s*collected_at\s+DESC\)/i
    );
  });

  it('creates the api_keys index on the auth hot path', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_api_keys_key\s+ON\s+skynet\.api_keys\(key\)/i
    );
  });

  it('is idempotent — every CREATE INDEX statement guards with IF NOT EXISTS', () => {
    const unguarded = [
      ...statementsOnly(upSql).matchAll(/CREATE\s+INDEX\s+(?!IF\s+NOT\s+EXISTS)/gi),
    ];
    expect(
      unguarded.length,
      'every CREATE INDEX must be IF NOT EXISTS — 040 may have partially applied'
    ).toBe(0);
  });

  it('uses no CONCURRENTLY statement, which cannot run inside the runner transaction', () => {
    expect(statementsOnly(upSql)).not.toMatch(/CONCURRENTLY/i);
    // The manual CONCURRENTLY path for busy databases is documented in prose.
    expect(upSql).toMatch(/NOTE ON LOCKING/i);
  });

  it('has a paired rollback dropping exactly what it created', () => {
    const created = createdIndexes(upSql).sort();
    const dropped = [
      ...downSql.matchAll(/DROP\s+INDEX\s+IF\s+EXISTS\s+skynet\.([a-z0-9_]+)/gi),
    ]
      .map((m) => m[1])
      .sort();
    expect(dropped).toEqual(created);
  });
});

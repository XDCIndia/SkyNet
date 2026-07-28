/**
 * Static guard for migration 221 — drop the duplicate composite index on
 * skynet.node_metrics(node_id, collected_at DESC).
 *
 * #800: idx_metrics_node_time (migration 040/214) and
 * idx_node_metrics_node_collected (migration 021/217) are byte-for-byte
 * identical indexes that nobody noticed because they were created under two
 * different names. This migration drops idx_node_metrics_node_collected and
 * keeps idx_metrics_node_time, since idx_metrics_node_time is the name
 * referenced by migrations 025/030/214, ws-server.ts, lib/db/schema.sql,
 * lib/db/schema-skynet.sql, and asserted to exist by
 * __tests__/lib/core-indexes-migration.test.ts.
 *
 * This test pins that decision so a future migration can't casually
 * re-introduce the duplicate under a third name, or drop the wrong one and
 * break the 214 guard test / a fresh migrate.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '221_drop_duplicate_node_metrics_index.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '221_drop_duplicate_node_metrics_index.down.sql'),
  'utf-8'
);

/** Strips `--` line comments so assertions inspect statements, not prose. */
function statementsOnly(sql: string): string {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
}

/** Every migration file in the directory, keyed by numeric id. */
function allMigrationFiles(): { id: number; file: string; direction: 'up' | 'down' }[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .map((f) => f.match(/^(\d+)_.+\.(up|down)\.sql$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ id: parseInt(m[1]!, 10), file: m[0]!, direction: m[2] as 'up' | 'down' }));
}

describe('migration 221 — drop duplicate node_metrics composite index', () => {
  it('drops idx_node_metrics_node_collected, not idx_metrics_node_time', () => {
    expect(statementsOnly(upSql)).toMatch(
      /DROP\s+INDEX\s+IF\s+EXISTS\s+skynet\.idx_node_metrics_node_collected/i
    );
    // The survivor must never be dropped by this migration.
    expect(statementsOnly(upSql)).not.toMatch(
      /DROP\s+INDEX\s+(IF\s+EXISTS\s+)?skynet\.idx_metrics_node_time/i
    );
  });

  it('is idempotent — the DROP INDEX guards with IF EXISTS', () => {
    const unguarded = [
      ...statementsOnly(upSql).matchAll(/DROP\s+INDEX\s+(?!IF\s+EXISTS)/gi),
    ];
    expect(unguarded.length, 'DROP INDEX must be IF EXISTS — safe to re-run').toBe(0);
  });

  it('has a paired down.sql that re-creates exactly what it dropped', () => {
    const dropped = [
      ...statementsOnly(upSql).matchAll(/DROP\s+INDEX\s+IF\s+EXISTS\s+skynet\.([a-z0-9_]+)/gi),
    ].map((m) => m[1]);
    const recreated = [
      ...statementsOnly(downSql).matchAll(
        /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+([a-z0-9_]+)\s+ON\s+skynet\.node_metrics/gi
      ),
    ].map((m) => m[1]);
    expect(recreated.sort()).toEqual(dropped.sort());
  });

  it('down.sql recreates it on the same columns it had before the drop', () => {
    expect(statementsOnly(downSql)).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_node_metrics_node_collected\s+ON\s+skynet\.node_metrics\(node_id,\s*collected_at\s+DESC\)/i
    );
  });

  it('does not drop an index that any OTHER migration still creates', () => {
    const dropped = [
      ...statementsOnly(upSql).matchAll(/DROP\s+INDEX\s+IF\s+EXISTS\s+skynet\.([a-z0-9_]+)/gi),
    ].map((m) => m[1]!);

    const otherFiles = allMigrationFiles().filter(
      (f) => f.id !== 221 && f.direction === 'up'
    );

    const stillCreatedBy: Record<string, string[]> = {};
    for (const idx of dropped) {
      stillCreatedBy[idx] = [];
    }

    for (const { file } of otherFiles) {
      const content = statementsOnly(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8'));
      for (const idx of dropped) {
        const re = new RegExp(`CREATE\\s+INDEX\\s+IF\\s+NOT\\s+EXISTS\\s+${idx}\\b`, 'i');
        if (re.test(content)) {
          stillCreatedBy[idx]!.push(file);
        }
      }
    }

    // 021 and 217 are the migrations THIS one is deliberately superseding —
    // their continued existence is expected and fine (a fresh `migrate up`
    // creates it in 021/217 then drops it again in 221). Any OTHER migration
    // creating the dropped name would mean 221 breaks a later re-creation.
    for (const idx of dropped) {
      const unexpected = stillCreatedBy[idx]!.filter(
        (f) => !f.startsWith('021_') && !f.startsWith('217_')
      );
      expect(
        unexpected,
        `${idx} is dropped by 221 but still created by ${JSON.stringify(unexpected)} — ` +
          'a fresh `migrate up` would end up missing an index a later migration expects.'
      ).toEqual([]);
    }
  });

  it('does not use CONCURRENTLY, which cannot run inside the runner transaction', () => {
    expect(statementsOnly(upSql)).not.toMatch(/CONCURRENTLY/i);
    expect(upSql).toMatch(/NOTE ON LOCKING/i);
  });
});

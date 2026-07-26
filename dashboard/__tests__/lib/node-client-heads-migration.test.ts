/**
 * Static guard for migration 155 — node_client_heads table (Epic #474).
 *
 * The heartbeat route (app/api/v1/nodes/heartbeat/route.ts) upserts reported
 * per-client heads into skynet.node_client_heads; ClientHeadDivergenceDetector
 * (services/background-jobs.ts) and both divergence endpoints read it. This
 * test verifies the migration creates the table with the columns and primary
 * key those writers/readers rely on, and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '155_node_client_heads.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '155_node_client_heads.down.sql'), 'utf-8');

describe('migration 155 — node_client_heads table (#474)', () => {
  it('creates skynet.node_client_heads', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.node_client_heads\b/i,
    );
  });

  it('provides every column written or read by the watchdog', () => {
    const requiredColumns = [
      'node_id',
      'client_type',
      'client_version',
      'block_height',
      'block_hash',
      'is_syncing',
      'reported_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('uses (node_id, client_type) as the primary key for upsert semantics', () => {
    expect(upSql).toMatch(/PRIMARY\s+KEY\s*\(\s*node_id\s*,\s*client_type\s*\)/i);
  });

  it('cascades on node deletion and references skynet.nodes', () => {
    expect(upSql).toMatch(/REFERENCES\s+skynet\.nodes\(id\)\s+ON\s+DELETE\s+CASCADE/i);
  });

  it('indexes block_height and reported_at for the divergence job', () => {
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_node_client_heads_height/i);
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_node_client_heads_reported/i);
  });

  it('ships a paired rollback that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.node_client_heads/i);
  });
});

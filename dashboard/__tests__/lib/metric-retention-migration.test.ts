/**
 * Static guard for issue #681 — migration 198 creates the metric retention
 * lifecycle storage: the skynet.node_metrics_hourly warm-tier rollup table,
 * the skynet.cold_tier_exports cold-tier manifest, and the
 * skynet.rollup_node_metrics_1h rollup policy function that
 * lib/metric-retention.ts, /api/cron/metric-retention and the guarded deletes
 * in scripts/data-retention.sh rely on — plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '198_metric_retention_lifecycle.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '198_metric_retention_lifecycle.down.sql'), 'utf-8');

describe('migration 198 — metric retention lifecycle (#681)', () => {
  it('creates the warm-tier rollup table skynet.node_metrics_hourly', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.node_metrics_hourly\b/i);
    expect(upSql).toMatch(/PRIMARY\s+KEY\s*\(\s*node_id\s*,\s*bucket\s*\)/i);
  });

  it('provides every aggregate column the read path maps', () => {
    const requiredColumns = [
      'sample_count',
      'avg_block_height',
      'avg_sync_percent',
      'avg_peer_count',
      'avg_cpu_percent',
      'avg_memory_percent',
      'avg_disk_percent',
      'avg_rpc_latency_ms',
      'avg_chain_data_size',
      'avg_database_size',
      'avg_disk_read_bps',
      'avg_net_rx_bps',
      'rolled_up_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('creates the cold-tier manifest with a deterministic upsert key and range index', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.cold_tier_exports\b/i);
    expect(upSql).toMatch(/object_key\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i);
    expect(upSql).toMatch(/idx_cold_tier_exports_range/i);
    for (const column of ['range_start', 'range_end', 'row_count', 'byte_size', 'sha256']) {
      expect(upSql, `missing manifest column ${column}`).toContain(column);
    }
  });

  it('defines the incremental, idempotent rollup policy function', () => {
    expect(upSql).toMatch(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+skynet\.rollup_node_metrics_1h/i);
    expect(upSql).toMatch(/date_trunc\('hour',\s*collected_at\)/i);
    expect(upSql).toMatch(/ON\s+CONFLICT\s*\(\s*node_id\s*,\s*bucket\s*\)\s+DO\s+UPDATE/i);
    // incremental: only buckets with new raw samples are recomputed
    expect(upSql).toMatch(/last_sample_at\s*>\s*h\.rolled_up_at/i);
  });

  it('does not install a second raw-data retention policy (#456 lesson)', () => {
    expect(upSql).not.toMatch(/add_retention_policy/i);
    expect(upSql).not.toMatch(/DELETE\s+FROM\s+skynet\.node_metrics\b/i);
  });

  it('ships a paired rollback that drops function and tables', () => {
    expect(downSql).toMatch(/DROP\s+FUNCTION\s+IF\s+EXISTS\s+skynet\.rollup_node_metrics_1h/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.cold_tier_exports/i);
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.node_metrics_hourly/i);
  });
});

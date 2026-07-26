import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// #456: TimescaleDB migration hit a shadow table, retention policies
// contradicted each other, and masternode_snapshots allowed duplicate rows.
// These are static guards over the SQL/shell artifacts (no live DB in CI).

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');
const RETENTION_SCRIPT = join(__dirname, '..', '..', '..', 'scripts', 'data-retention.sh');

describe('#456 migration 021 targets the real hot table', () => {
  const sql = readFileSync(join(MIGRATIONS_DIR, '021_timescaledb.up.sql'), 'utf8');

  it('does not create a bare (public-schema) node_metrics shadow table', () => {
    expect(sql).not.toMatch(/CREATE TABLE IF NOT EXISTS node_metrics\b/);
  });

  it('converts skynet.node_metrics partitioned by collected_at', () => {
    expect(sql).toMatch(/create_hypertable\(\s*'skynet\.node_metrics'\s*,\s*'collected_at'/);
  });

  it('configures compression on skynet.node_metrics', () => {
    expect(sql).toMatch(/ALTER TABLE skynet\.node_metrics SET/);
    expect(sql).toMatch(/add_compression_policy\('skynet\.node_metrics'/);
  });

  it('does not install a second retention policy (018 owns retention)', () => {
    expect(sql).not.toContain('add_retention_policy');
  });

  it('drops the shadow table left by the pre-fix version', () => {
    expect(sql).toMatch(/DROP TABLE IF EXISTS public\.node_metrics/);
  });
});

describe('#456 masternode_snapshots uniqueness (migration 122)', () => {
  const sql = readFileSync(join(MIGRATIONS_DIR, '122_masternode_snapshots_unique.up.sql'), 'utf8');

  it('dedups existing rows before adding the constraint', () => {
    expect(sql).toMatch(/DELETE FROM skynet\.masternode_snapshots/);
    expect(sql.indexOf('DELETE FROM')).toBeLessThan(sql.indexOf('ADD CONSTRAINT'));
  });

  it('enforces UNIQUE (address, epoch)', () => {
    expect(sql).toMatch(/UNIQUE \(address, epoch\)/);
  });

  it('has a matching down migration', () => {
    const down = readFileSync(join(MIGRATIONS_DIR, '122_masternode_snapshots_unique.down.sql'), 'utf8');
    expect(down).toMatch(/DROP CONSTRAINT IF EXISTS masternode_snapshots_address_epoch_key/);
  });
});

describe('#456 retention script alignment', () => {
  const script = readFileSync(RETENTION_SCRIPT, 'utf8');

  it('keeps node_metrics for 90 days, matching skynet.cleanup_old_metrics()', () => {
    expect(script).toContain('RETENTION_DAYS_METRICS:-90');
    // node_metrics deletion must not use the 7-day raw window anymore
    const retainFn = script.slice(
      script.indexOf('retain_node_metrics()'),
      script.indexOf('retain_peer_snapshots()'),
    );
    expect(retainFn).not.toContain('RETENTION_DAYS_RAW');
  });

  it('adds no TimescaleDB retention policy from setup_partitioning', () => {
    const setupFn = script.slice(script.indexOf('setup_partitioning()'), script.indexOf('show_help()'));
    expect(setupFn).not.toContain('add_retention_policy');
  });

  it('DB fallbacks match docker-compose (5432 / skynet / skynet)', () => {
    expect(script).toContain('DB_PORT:-5432');
    expect(script).toContain('DB_NAME:-skynet}');
    expect(script).toContain('DB_USER:-skynet}');
  });
});

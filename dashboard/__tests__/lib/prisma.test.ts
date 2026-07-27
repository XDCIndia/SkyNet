/**
 * Unit tests for the incremental Prisma setup (Issue #370)
 *
 * No live DB required — Prisma connects lazily. Covers:
 *  - prisma/schema.prisma mirrors the skynet schema (models, mappings)
 *  - lib/prisma.ts exports a lazily-connected PrismaClient singleton
 *  - the generated client exposes delegates for the core tables
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

const schemaPath = path.resolve(__dirname, '../../prisma/schema.prisma');
const schema = readFileSync(schemaPath, 'utf8');

// ---------------------------------------------------------------------------
// schema.prisma structural checks
// ---------------------------------------------------------------------------

describe('prisma/schema.prisma', () => {
  it('targets PostgreSQL and the skynet schema via DATABASE_URL', () => {
    expect(schema).toContain('provider = "postgresql"');
    expect(schema).toContain('url      = env("DATABASE_URL")');
    expect(schema).toContain('schemas  = ["skynet"]');
  });

  it('maps every model into the skynet schema', () => {
    const models = schema.match(/^model\s+\w+/gm) ?? [];
    const schemaAttrs = schema.match(/@@schema\("skynet"\)/g) ?? [];
    expect(models.length).toBeGreaterThan(0);
    expect(schemaAttrs.length).toBe(models.length);
  });

  it('covers the core fleet tables', () => {
    for (const table of [
      'nodes',
      'node_metrics',
      'incidents',
      'alerts',
      'alert_rules',
      'api_keys',
      'stats_blocks',
      'peer_snapshots',
    ]) {
      expect(schema).toContain(`@@map("${table}")`);
    }
  });

  it('covers the feature tables added by migrations 103–123', () => {
    for (const table of [
      'client_version_snapshots',
      'stall_predictions',
      'penalty_events',
      'sealing_stats',
      'mempool_txs',
      'rpc_probe_results',
      'client_diversity_snapshots',
      'protocol_upgrades',
      'share_links',
      'p2p_peers',
      'reward_ledger',
      'broadcasts',
      'contract_watches',
      'container_health',
      'node_logs',
      'peers',
    ]) {
      expect(schema).toContain(`@@map("${table}")`);
    }
  });

  it('covers the schema-orm tables added by migrations 126–127 (#369, #368)', () => {
    for (const table of [
      'consensus_health_scores',
      'consensus_metrics',
      'masternode_history',
      'masternode_metrics',
      'masternode_scores',
    ]) {
      expect(schema).toContain(`@@map("${table}")`);
    }
  });
});

// ---------------------------------------------------------------------------
// Prisma client singleton
// ---------------------------------------------------------------------------

describe('lib/prisma', () => {
  it('exports a lazily-connected client with model delegates', async () => {
    const { prisma } = await import('@/lib/prisma');
    expect(prisma).toBeDefined();
    // Delegates exist without touching the database (lazy connect).
    expect(typeof prisma.node.findUnique).toBe('function');
    expect(typeof prisma.nodeMetric.findMany).toBe('function');
    expect(typeof prisma.incident.create).toBe('function');
    expect(typeof prisma.consensusHealthScore.findMany).toBe('function');
    expect(typeof prisma.masternodeScore.findMany).toBe('function');
    expect(typeof prisma.$queryRaw).toBe('function');
  });

  it('reuses the same client instance across imports', async () => {
    const first = (await import('@/lib/prisma')).prisma;
    const second = (await import('@/lib/prisma')).default;
    expect(first).toBe(second);
  });
});

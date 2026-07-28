/**
 * XDC SkyNet — Client Diversity Radar (#476)
 *
 * Aggregates the client type/version distribution across verified nodes
 * (heartbeat seen in the last 24h), snapshots it daily for 30/90-day trends,
 * and warns admins when a single client exceeds CONCENTRATION_LIMIT (66%) of
 * the verified fleet — the supermajority-risk threshold.
 */

import { getSharedPool } from '@/lib/db/shared-pool';
import { fireAlert } from './alert-trigger-engine';

const pool = getSharedPool();

const CONCENTRATION_LIMIT = parseFloat(process.env.CLIENT_CONCENTRATION_LIMIT || '0.66');
// Network-level alerts use the nil UUID (alerts.node_id is UUID-typed)
const NETWORK_NODE_ID = '00000000-0000-0000-0000-000000000000';

export interface ClientDistribution {
  clientType: string;
  nodeCount: number;
  share: number;
  versions: { version: string; nodeCount: number }[];
}

export async function getClientDistribution(network = 'mainnet'): Promise<ClientDistribution[]> {
  const client = await pool.connect();
  try {
    const result = await client.query(
      `SELECT
         COALESCE(NULLIF(client_type, ''), 'unknown') AS client_type,
         COALESCE(NULLIF(client_version, ''), 'unknown') AS client_version,
         COUNT(*) AS node_count
       FROM skynet.nodes
       WHERE is_active = true
         AND network = $1
         AND last_heartbeat > NOW() - INTERVAL '24 hours'
       GROUP BY 1, 2
       ORDER BY 1, node_count DESC`,
      [network]
    );

    const total = result.rows.reduce((s: number, r: any) => s + parseInt(r.node_count, 10), 0);
    const byType = new Map<string, ClientDistribution>();

    for (const row of result.rows) {
      const count = parseInt(row.node_count, 10);
      if (!byType.has(row.client_type)) {
        byType.set(row.client_type, { clientType: row.client_type, nodeCount: 0, share: 0, versions: [] });
      }
      const entry = byType.get(row.client_type)!;
      entry.nodeCount += count;
      entry.versions.push({ version: row.client_version, nodeCount: count });
    }

    for (const entry of byType.values()) {
      entry.share = total > 0 ? entry.nodeCount / total : 0;
    }

    return [...byType.values()].sort((a, b) => b.nodeCount - a.nodeCount);
  } finally {
    client.release();
  }
}

export async function runDiversityRadar(network = 'mainnet'): Promise<void> {
  const client = await pool.connect();
  try {
    const distribution = await getClientDistribution(network);
    if (distribution.length === 0) return;

    // Daily snapshot (upsert — re-runs within a day refresh the numbers)
    for (const d of distribution) {
      await client.query(
        `INSERT INTO skynet.client_diversity_snapshots
           (snapshot_date, network, client_type, node_count, share)
         VALUES (CURRENT_DATE, $1, $2, $3, $4)
         ON CONFLICT (snapshot_date, network, client_type) DO UPDATE SET
           node_count = EXCLUDED.node_count,
           share      = EXCLUDED.share`,
        [network, d.clientType, d.nodeCount, d.share]
      );
    }

    // Concentration warning (admin-level)
    const dominant = distribution[0]!;
    if (dominant.share > CONCENTRATION_LIMIT) {
      await fireAlert(client, {
        ruleType: 'client_concentration',
        nodeId: NETWORK_NODE_ID,
        nodeName: 'Network',
        severity: 'warning',
        title: `Client concentration warning: ${dominant.clientType}`,
        message: `${dominant.clientType} runs ${(dominant.share * 100).toFixed(1)}% of verified nodes ` +
          `(>${CONCENTRATION_LIMIT * 100}% supermajority threshold) — a bug in this client could halt the network`,
        extraKey: `client-concentration-${dominant.clientType}`,
      });
    }
  } catch (err: any) {
    if (!err.message?.includes('does not exist')) {
      console.error('[DiversityRadar] run error:', err.message);
    }
  } finally {
    client.release();
  }
}

// ─────────────────────────────────────────────────────────────
// Scheduler
// ─────────────────────────────────────────────────────────────

let _radarInterval: NodeJS.Timeout | null = null;

export function startDiversityRadar(intervalMs = 6 * 60 * 60_000): void {
  if (_radarInterval) return;
  setTimeout(() => {
    runDiversityRadar().catch(err => console.error('[DiversityRadar] initial run error:', err));
  }, 3 * 60_000);
  _radarInterval = setInterval(() => {
    runDiversityRadar().catch(err => console.error('[DiversityRadar] error:', err));
  }, intervalMs);
  console.log(`[DiversityRadar] started, interval=${intervalMs}ms, concentration>${CONCENTRATION_LIMIT * 100}%`);
}

export function stopDiversityRadar(): void {
  if (_radarInterval) {
    clearInterval(_radarInterval);
    _radarInterval = null;
  }
}

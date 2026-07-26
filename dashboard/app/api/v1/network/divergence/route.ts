import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';

/**
 * GET /api/v1/network/divergence
 * Epic #474 — fleet-wide multi-client divergence watchdog (visibility layer).
 *
 * Surfaces the state collected by BlockHashDivergenceDetector /
 * DivergenceResolver (dashboard/services/background-jobs.ts):
 *   - chains compared: latest reported head per active node, grouped by client type
 *   - current divergence status per chain and fleet-wide
 *   - active (unresolved) + recent divergence events, aggregated per client pair
 *   - clientHeads: latest reported head per (node, client) pair from
 *     skynet.node_client_heads (migration 155), with per-node in-sync flags
 *
 * Query params:
 *   window — 1h | 6h | 24h | 7d (default 24h); bounds the recent-event history
 *
 * The block_divergence_events table is created by migrations 006/116. When it
 * is absent the endpoint degrades gracefully: HTTP 200 with available:false
 * and the live chain comparison still populated. Same for clientHeads when
 * migration 155 has not been applied.
 */

const WINDOWS: Record<string, string> = {
  '1h': '1 hour',
  '6h': '6 hours',
  '24h': '24 hours',
  '7d': '7 days',
};

const ACTIVE_EVENTS_LIMIT = 100;
const RECENT_EVENTS_LIMIT = 200;

type DivergenceStatus = 'in_sync' | 'diverged' | 'unknown';

interface ChainNode {
  nodeId: string;
  nodeName: string;
  blockHeight: number;
  hashPrefix: string | null;
}

interface ChainSummary {
  clientType: string;
  nodeCount: number;
  latestBlockHeight: number;
  headHashPrefix: string | null;
  nodes: ChainNode[];
}

function isMissingTable(err: any): boolean {
  return err?.code === '42P01' || Boolean(err?.message?.includes('does not exist'));
}

function hashPrefix(hash: unknown): string | null {
  return typeof hash === 'string' && hash.length > 0 ? hash.slice(0, 12) : null;
}

/** Group latest-per-node head rows by client type. */
function buildChains(rows: any[]): ChainSummary[] {
  const byClient = new Map<string, ChainNode[]>();

  for (const row of rows) {
    // client_type / name are node-reported strings — carried as plain JSON
    // strings only; never interpolated into SQL or HTML.
    const clientType = typeof row.client_type === 'string' && row.client_type.length > 0
      ? row.client_type
      : 'unknown';
    const node: ChainNode = {
      nodeId: String(row.node_id),
      nodeName: String(row.node_name ?? ''),
      blockHeight: Number(row.block_height) || 0,
      hashPrefix: hashPrefix(row.block_hash),
    };
    const list = byClient.get(clientType) ?? [];
    list.push(node);
    byClient.set(clientType, list);
  }

  return [...byClient.entries()]
    .map(([clientType, nodes]) => {
      const latestBlockHeight = Math.max(...nodes.map((n) => n.blockHeight));
      const head = nodes.find((n) => n.blockHeight === latestBlockHeight) ?? nodes[0];
      return {
        clientType,
        nodeCount: nodes.length,
        latestBlockHeight,
        headHashPrefix: head?.hashPrefix ?? null,
        nodes: nodes.sort((a, b) => b.blockHeight - a.blockHeight),
      };
    })
    .sort((a, b) => a.clientType.localeCompare(b.clientType));
}

/**
 * Fleet status from live heads: at the highest block height reported by at
 * least two distinct client types, all reported hashes must agree.
 */
function fleetStatusFromChains(chainRows: any[]): DivergenceStatus {
  // height -> clientType -> Set(hash)
  const byHeight = new Map<number, Map<string, Set<string>>>();

  for (const row of chainRows) {
    const height = Number(row.block_height) || 0;
    const clientType = row.client_type || 'unknown';
    const hash = typeof row.block_hash === 'string' ? row.block_hash.toLowerCase() : '';
    if (!height || !hash) continue;

    if (!byHeight.has(height)) byHeight.set(height, new Map());
    const byClient = byHeight.get(height)!;
    if (!byClient.has(clientType)) byClient.set(clientType, new Set());
    byClient.get(clientType)!.add(hash);
  }

  const comparableHeights = [...byHeight.entries()]
    .filter(([, byClient]) => byClient.size >= 2)
    .map(([height]) => height)
    .sort((a, b) => b - a);

  const referenceHeight = comparableHeights[0];
  if (referenceHeight === undefined) return 'unknown';

  const byClient = byHeight.get(referenceHeight)!;
  const distinctHashes = new Set<string>();
  for (const hashes of byClient.values()) {
    for (const h of hashes) distinctHashes.add(h);
  }
  return distinctHashes.size > 1 ? 'diverged' : 'in_sync';
}

function mapEvent(row: any) {
  const resolvedAt = row.resolved_at ?? null;
  return {
    id: Number(row.id),
    blockHeight: Number(row.block_height),
    nodeA: {
      id: String(row.node_a_id),
      name: row.node_a_name != null ? String(row.node_a_name) : null,
      clientType: row.node_a_client_type != null ? String(row.node_a_client_type) : 'unknown',
      hashPrefix: hashPrefix(row.node_a_hash),
    },
    nodeB: {
      id: String(row.node_b_id),
      name: row.node_b_name != null ? String(row.node_b_name) : null,
      clientType: row.node_b_client_type != null ? String(row.node_b_client_type) : 'unknown',
      hashPrefix: hashPrefix(row.node_b_hash),
    },
    detectedAt: row.detected_at,
    resolvedAt,
    state: resolvedAt ? 'resolved' as const : 'active' as const,
  };
}

/** Aggregate active + recent events per client pair (order-insensitive). */
function buildPairSummary(activeEvents: any[], recentEvents: any[]) {
  const pairs = new Map<string, {
    clientA: string;
    clientB: string;
    active: number;
    recent: number;
    lastDetectedAt: string | null;
  }>();

  const bump = (row: any, field: 'active' | 'recent') => {
    const a = row.node_a_client_type != null ? String(row.node_a_client_type) : 'unknown';
    const b = row.node_b_client_type != null ? String(row.node_b_client_type) : 'unknown';
    const [clientA, clientB] = a.localeCompare(b) <= 0 ? [a, b] : [b, a];
    const key = `${clientA} ${clientB}`;
    const entry = pairs.get(key) ?? { clientA, clientB, active: 0, recent: 0, lastDetectedAt: null };
    entry[field] += 1;
    const detectedAt = row.detected_at instanceof Date
      ? row.detected_at.toISOString()
      : String(row.detected_at);
    if (!entry.lastDetectedAt || detectedAt > entry.lastDetectedAt) {
      entry.lastDetectedAt = detectedAt;
    }
    pairs.set(key, entry);
  };

  for (const row of activeEvents) bump(row, 'active');
  for (const row of recentEvents) bump(row, 'recent');

  return [...pairs.values()].sort((a, b) => a.clientA.localeCompare(b.clientA));
}

interface ClientHeadEntry {
  clientType: string;
  clientVersion: string | null;
  blockHeight: number;
  hashPrefix: string | null;
  isSyncing: boolean;
  reportedAt: unknown;
}

/**
 * Group node_client_heads rows per node. inSync is false when the node's
 * clients disagree on the hash at the highest height reported by ≥2 clients,
 * null when there is no comparable height (e.g. single-client nodes).
 */
function buildClientHeads(rows: any[]) {
  const byNode = new Map<string, {
    nodeId: string;
    nodeName: string;
    clients: ClientHeadEntry[];
  }>();

  for (const row of rows) {
    const nodeId = String(row.node_id);
    const entry = byNode.get(nodeId) ?? {
      nodeId,
      nodeName: String(row.node_name ?? ''),
      clients: [],
    };
    entry.clients.push({
      clientType: String(row.client_type ?? 'unknown'),
      clientVersion: row.client_version != null ? String(row.client_version) : null,
      blockHeight: Number(row.block_height) || 0,
      hashPrefix: hashPrefix(row.block_hash),
      isSyncing: Boolean(row.is_syncing),
      reportedAt: row.reported_at,
    });
    byNode.set(nodeId, entry);
  }

  return [...byNode.values()].map((node) => {
    const byHeight = new Map<number, string[]>();
    for (const c of node.clients) {
      if (!c.blockHeight || !c.hashPrefix) continue;
      if (!byHeight.has(c.blockHeight)) byHeight.set(c.blockHeight, []);
      byHeight.get(c.blockHeight)!.push(c.hashPrefix);
    }
    const reference = [...byHeight.entries()]
      .filter(([, hashes]) => hashes.length >= 2)
      .map(([height]) => height)
      .sort((a, b) => b - a)[0];
    const inSync = reference === undefined
      ? null
      : new Set(byHeight.get(reference)!).size <= 1;

    return {
      ...node,
      clients: node.clients.sort((a, b) => a.clientType.localeCompare(b.clientType)),
      inSync,
    };
  }).sort((a, b) => a.nodeName.localeCompare(b.nodeName));
}

export async function GET(request: NextRequest) {
  try {
    // Authenticate request
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const { searchParams } = new URL(request.url);
    const windowParam = (searchParams.get('window') || '24h').toLowerCase();

    const interval = WINDOWS[windowParam];
    if (!interval) {
      return NextResponse.json(
        { error: 'Invalid window. Allowed: 1h, 6h, 24h, 7d', code: 'INVALID_WINDOW' },
        { status: 400 }
      );
    }

    // Latest reported head per active node (drives "chains compared").
    // This reads node_metrics only, so it works even when the divergence
    // events table has not been created yet.
    const chainRows = await queryAll(`
      SELECT DISTINCT ON (n.id)
        n.id           AS node_id,
        n.name         AS node_name,
        n.client_type  AS client_type,
        m.block_height AS block_height,
        m.block_hash   AS block_hash
      FROM skynet.nodes n
      JOIN skynet.node_metrics m ON m.node_id = n.id
      WHERE n.is_active = true
        AND m.block_hash IS NOT NULL
        AND m.collected_at > NOW() - INTERVAL '10 minutes'
      ORDER BY n.id, m.collected_at DESC
    `);

    let available = true;
    let activeRows: any[] = [];
    let recentRows: any[] = [];

    const EVENT_SELECT = `
      SELECT e.id, e.block_height,
             e.node_a_id, e.node_a_hash, e.node_b_id, e.node_b_hash,
             e.detected_at, e.resolved_at,
             na.name        AS node_a_name,
             na.client_type AS node_a_client_type,
             nb.name        AS node_b_name,
             nb.client_type AS node_b_client_type
        FROM skynet.block_divergence_events e
        LEFT JOIN skynet.nodes na ON na.id = e.node_a_id
        LEFT JOIN skynet.nodes nb ON nb.id = e.node_b_id
    `;

    try {
      activeRows = await queryAll(`
        ${EVENT_SELECT}
        WHERE e.resolved_at IS NULL
        ORDER BY e.detected_at DESC
        LIMIT ${ACTIVE_EVENTS_LIMIT}
      `);
      recentRows = await queryAll(
        `${EVENT_SELECT}
         WHERE e.detected_at > NOW() - $1::interval
         ORDER BY e.detected_at DESC
         LIMIT ${RECENT_EVENTS_LIMIT}
        `,
        [interval]
      );
    } catch (err: any) {
      if (isMissingTable(err)) {
        // Migrations 006/116 not applied yet — degrade gracefully.
        available = false;
        activeRows = [];
        recentRows = [];
      } else {
        throw err;
      }
    }

    // Latest reported head per (node, client) pair — migration 155. Feeds the
    // multi-client section of the fleet consensus view. Degrades gracefully
    // when the table has not been created yet.
    let headsAvailable = true;
    let headRows: any[] = [];
    try {
      headRows = await queryAll(`
        SELECT h.node_id, h.client_type, h.client_version,
               h.block_height, h.block_hash, h.is_syncing, h.reported_at,
               n.name AS node_name
          FROM skynet.node_client_heads h
          JOIN skynet.nodes n ON n.id = h.node_id
         WHERE n.is_active = true
           AND h.reported_at > NOW() - INTERVAL '10 minutes'
         ORDER BY h.node_id, h.client_type
      `) ?? [];
    } catch (err: any) {
      if (isMissingTable(err)) {
        headsAvailable = false;
        headRows = [];
      } else {
        throw err;
      }
    }

    // Client heads that disagree at a shared height count as divergence too,
    // even before the detector job has persisted an event.
    const clientHeads = buildClientHeads(headRows);

    const chains = buildChains(chainRows);
    const pairSummary = buildPairSummary(activeRows, recentRows);

    let status: DivergenceStatus = fleetStatusFromChains(chainRows);
    if (available && activeRows.length > 0) {
      // Unresolved detector events trump the live-head comparison (the
      // resolver marks events resolved once the fleet re-converges).
      status = 'diverged';
    }
    if (status === 'in_sync' && clientHeads.some((n) => n.inSync === false)) {
      status = 'diverged';
    }

    return NextResponse.json({
      success: true,
      data: {
        available,
        status,
        window: windowParam,
        chains,
        pairSummary,
        events: recentRows.map(mapEvent),
        clientHeads: {
          available: headsAvailable,
          nodes: clientHeads,
        },
        summary: {
          chainsCompared: chains.length,
          activeEvents: activeRows.length,
          recentEvents: recentRows.length,
        },
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching divergence status:', error);

    return NextResponse.json(
      { error: 'Failed to fetch divergence status', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

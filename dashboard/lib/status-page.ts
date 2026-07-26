/**
 * Public network status page — Issue #641.
 *
 * Auto-generates a statuspage.io-style public surface from the telemetry
 * SkyNet already collects. Three pieces:
 *
 *   1. Component registry (STATUS_COMPONENTS) — the canonical list of
 *      user-visible components, split by scope:
 *        - 'chain'    components are computed per network (consensus health
 *                     from XDPoS telemetry via lib/consensus.ts);
 *        - 'platform' components describe the SkyNet pipeline itself
 *                     (ingestor lag, collector liveness, ws queue depth,
 *                     database reachability, synthetic RPC probes) and are
 *                     sourced from skynet.self_metrics / skynet.node_metrics /
 *                     skynet.rpc_probe_results — the same telemetry behind
 *                     /api/v1/health (#690).
 *   2. Health computation — each component resolves to a public status
 *      (operational / degraded_performance / partial_outage / major_outage /
 *      unknown). Everything degrades gracefully: a missing migration, a
 *      stalled DB, or an unreachable chain RPC yields 'unknown', never a 500.
 *   3. Payload builders consumed by the public surfaces:
 *        - GET /api/v1/status (unauthenticated, like /api/v1/health);
 *        - app/status/page.tsx (public SSR page).
 *
 * The full payload is cached in-process for STATUS_PAGE_CACHE_TTL_SECONDS so
 * a busy status page cannot hammer the chain RPCs — consensus probing alone
 * is ~4 JSON-RPC calls per network per build.
 */

import { getChainConfig, chainIdForNetworkName } from './chains';
import { checkConsensusHealth } from './consensus';
import { checkDatabase } from './health';
import { query } from './db';
import { logger } from './logger';
import { memGet, memSet } from './cache';
import {
  computeIngestorLag,
  getSelfMetricRows,
  freshnessStatus,
  queueDepthStatus,
  SELF_METRIC,
  INGESTOR_LAG_WARN_SECONDS,
  INGESTOR_LAG_CRIT_SECONDS,
  COLLECTOR_STALE_WARN_SECONDS,
  COLLECTOR_STALE_CRIT_SECONDS,
  type ComponentStatus,
} from './self-monitor';
import { notifyStatusTransition } from './status-subscribers';

// ---------------------------------------------------------------------------
// Public status vocabulary
// ---------------------------------------------------------------------------

/** Component-level status as shown on the public page. */
export type PublicStatus =
  | 'operational'
  | 'degraded_performance'
  | 'partial_outage'
  | 'major_outage'
  | 'unknown';

/** Overall banner status ('unknown' never bubbles up to the banner). */
export type OverallStatus =
  | 'operational'
  | 'degraded_performance'
  | 'partial_outage'
  | 'major_outage';

const SEVERITY: Record<PublicStatus, number> = {
  unknown: 0,
  operational: 1,
  degraded_performance: 2,
  partial_outage: 3,
  major_outage: 4,
};

/** Map internal component up/down vocabulary to the public one. */
export function publicStatusFromComponent(status: ComponentStatus): PublicStatus {
  switch (status) {
    case 'up':
      return 'operational';
    case 'degraded':
      return 'degraded_performance';
    case 'down':
      return 'major_outage';
    default:
      return 'unknown';
  }
}

/**
 * Worst-of rollup across a group of components. 'unknown' never drags a
 * group down (a telemetry gap is not an outage), but a group where *nothing*
 * is known reports 'unknown'.
 */
export function rollupPublicStatus(statuses: PublicStatus[]): PublicStatus {
  if (statuses.length === 0) return 'unknown';
  const known = statuses.filter((s) => s !== 'unknown');
  if (known.length === 0) return 'unknown';
  return known.reduce(
    (worst, s) => (SEVERITY[s] > SEVERITY[worst] ? s : worst),
    'operational' as PublicStatus,
  );
}

/**
 * Banner status across every component on the page. When every component is
 * 'unknown' we report degraded_performance rather than operational — "we
 * can't see anything" must never render as a green banner.
 */
export function computeOverallStatus(statuses: PublicStatus[]): OverallStatus {
  const known = statuses.filter((s) => s !== 'unknown');
  if (known.length === 0) return 'degraded_performance';
  if (known.every((s) => s === 'major_outage')) return 'major_outage';
  if (known.some((s) => s === 'major_outage')) return 'partial_outage';
  if (known.some((s) => s === 'degraded_performance' || s === 'partial_outage')) {
    return 'degraded_performance';
  }
  return 'operational';
}

// ---------------------------------------------------------------------------
// Component registry
// ---------------------------------------------------------------------------

export type ComponentScope = 'chain' | 'platform';

export interface StatusComponentDef {
  id: string;
  name: string;
  description: string;
  scope: ComponentScope;
}

export const STATUS_COMPONENTS: readonly StatusComponentDef[] = [
  {
    id: 'consensus',
    name: 'Consensus & Finality',
    description:
      'XDPoS block production — masternode quorum and QC validation at epoch boundaries',
    scope: 'chain',
  },
  {
    id: 'ingestor',
    name: 'Telemetry Ingestion',
    description: 'Block and node telemetry landing in the metrics store',
    scope: 'platform',
  },
  {
    id: 'collector',
    name: 'Fleet Collector',
    description: 'Scheduled collection of node metrics across the fleet',
    scope: 'platform',
  },
  {
    id: 'websocket',
    name: 'Realtime Gateway',
    description: 'WebSocket fan-out of live stats to dashboards',
    scope: 'platform',
  },
  {
    id: 'database',
    name: 'Telemetry Store',
    description: 'PostgreSQL backing all dashboard and API reads',
    scope: 'platform',
  },
  {
    id: 'rpc-endpoints',
    name: 'Public RPC Endpoints',
    description: 'Outside-in synthetic probes of public XDC JSON-RPC endpoints',
    scope: 'platform',
  },
] as const;

/**
 * Networks surfaced on the public status page (#641: mainnet + testnet).
 * Resolved through the chain registry (#495) so labels/params stay in sync.
 */
export const STATUS_PAGE_NETWORKS: readonly string[] = ['mainnet', 'apothem'];

// ---------------------------------------------------------------------------
// Payload types
// ---------------------------------------------------------------------------

export interface StatusComponentState {
  id: string;
  name: string;
  description: string;
  status: PublicStatus;
  /** Short human detail ("score 100", "lag 12s") — never internal errors verbatim. */
  detail: string | null;
}

export interface NetworkStatus {
  network: string;
  chainId: number;
  name: string;
  status: PublicStatus;
  components: StatusComponentState[];
}

export interface StatusPagePayload {
  generatedAt: string;
  overall: OverallStatus;
  networks: NetworkStatus[];
  platform: {
    status: PublicStatus;
    components: StatusComponentState[];
  };
}

// ---------------------------------------------------------------------------
// Component probes (telemetry sources)
// ---------------------------------------------------------------------------

/** Max time to wait on chain RPCs before calling consensus 'unknown'. */
export const CONSENSUS_PROBE_TIMEOUT_MS = 8_000;

function componentDef(id: string): StatusComponentDef {
  const def = STATUS_COMPONENTS.find((c) => c.id === id);
  if (!def) throw new Error(`unknown status component: ${id}`);
  return def;
}

function toState(
  id: string,
  status: PublicStatus,
  detail: string | null,
): StatusComponentState {
  const def = componentDef(id);
  return { id: def.id, name: def.name, description: def.description, status, detail };
}

/**
 * Chain-scoped consensus probe. Healthy → operational; unhealthy → degraded
 * or outage by score; RPC failure/timeout → unknown (a monitoring blind spot
 * is not a chain outage).
 */
export async function probeChainConsensus(
  network: string,
): Promise<{ status: PublicStatus; detail: string | null }> {
  try {
    const result = await Promise.race([
      checkConsensusHealth(network),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('consensus probe timeout')), CONSENSUS_PROBE_TIMEOUT_MS),
      ),
    ]);
    if (result.healthy) {
      return { status: 'operational', detail: `health score ${result.score}` };
    }
    return {
      status: result.score >= 50 ? 'degraded_performance' : 'major_outage',
      // Issues come from our own checker (fixed strings + counts), safe to show.
      detail: result.issues[0] ?? `health score ${result.score}`,
    };
  } catch (err) {
    logger.warn('Status page: consensus probe failed', {
      network,
      error: String(err),
    });
    return { status: 'unknown', detail: 'consensus telemetry unavailable' };
  }
}

/** Platform-scoped probes — one per platform component in the registry. */
async function probePlatformComponents(): Promise<StatusComponentState[]> {
  const [db, lag, selfMetrics, rpcProbes] = await Promise.all([
    checkDatabase(),
    computeIngestorLag(),
    getSelfMetricRows(),
    probeRpcEndpoints(),
  ]);

  const lastCycle = selfMetrics.rows.find((r) => r.metric === SELF_METRIC.COLLECTOR_LAST_CYCLE);
  const collectorAge = lastCycle
    ? Math.max(0, Math.round((Date.now() - new Date(lastCycle.updated_at).getTime()) / 1000))
    : null;
  const wsDepth = selfMetrics.rows.find((r) => r.metric === SELF_METRIC.WS_QUEUE_DEPTH);

  return [
    toState(
      'database',
      publicStatusFromComponent(db.status === 'fail' ? 'down' : db.status === 'degraded' ? 'degraded' : 'up'),
      db.status === 'fail' ? 'telemetry store unreachable' : null,
    ),
    toState(
      'ingestor',
      publicStatusFromComponent(
        freshnessStatus(lag.lagSeconds, INGESTOR_LAG_WARN_SECONDS, INGESTOR_LAG_CRIT_SECONDS),
      ),
      lag.lagSeconds != null ? `last ingest ${lag.lagSeconds}s ago` : null,
    ),
    toState(
      'collector',
      publicStatusFromComponent(
        freshnessStatus(collectorAge, COLLECTOR_STALE_WARN_SECONDS, COLLECTOR_STALE_CRIT_SECONDS),
      ),
      collectorAge != null ? `last cycle ${collectorAge}s ago` : null,
    ),
    toState(
      'websocket',
      publicStatusFromComponent(queueDepthStatus(wsDepth != null ? Number(wsDepth.value) : null)),
      wsDepth != null ? `queue depth ${Number(wsDepth.value)} bytes` : null,
    ),
    rpcProbes,
  ];
}

/**
 * Synthetic RPC probe rollup (migration 108) — share of successful probes in
 * the last 15 minutes across all configured public endpoints. Missing table
 * or no data → unknown.
 */
async function probeRpcEndpoints(): Promise<StatusComponentState> {
  try {
    const result = await query<{ total: string; ok: string }>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ok)::int AS ok
         FROM skynet.rpc_probe_results
        WHERE ts > NOW() - INTERVAL '15 minutes'`,
    );
    const total = Number(result.rows[0]?.total ?? 0);
    const ok = Number(result.rows[0]?.ok ?? 0);
    if (total === 0) {
      return toState('rpc-endpoints', 'unknown', 'no probe data yet');
    }
    const uptime = ok / total;
    const pct = `${Math.round(uptime * 100)}% probe success (15m)`;
    if (uptime >= 0.9) return toState('rpc-endpoints', 'operational', pct);
    if (uptime >= 0.5) return toState('rpc-endpoints', 'degraded_performance', pct);
    return toState('rpc-endpoints', 'major_outage', pct);
  } catch (err) {
    if (!String(err).includes('does not exist')) {
      logger.warn('Status page: rpc probe rollup failed', { error: String(err) });
    }
    return toState('rpc-endpoints', 'unknown', 'probe telemetry unavailable');
  }
}

// ---------------------------------------------------------------------------
// Payload builders
// ---------------------------------------------------------------------------

export const STATUS_PAGE_CACHE_KEY = 'skynet:status-page';
export const STATUS_PAGE_CACHE_TTL_SECONDS = 30;

/** Per-network status (chain-scoped components only, for now: consensus). */
export async function buildNetworkStatus(network: string): Promise<NetworkStatus | null> {
  const chainId = chainIdForNetworkName(network);
  if (chainId === undefined) return null;
  const cfg = getChainConfig(chainId);

  const consensus = await probeChainConsensus(cfg.network);
  const components: StatusComponentState[] = [
    toState('consensus', consensus.status, consensus.detail),
  ];

  return {
    network: cfg.network,
    chainId: cfg.chainId,
    name: cfg.name,
    status: rollupPublicStatus(components.map((c) => c.status)),
    components,
  };
}

/** Uncached build — exported for tests and for callers that need freshness. */
export async function buildStatusPagePayloadUncached(): Promise<StatusPagePayload> {
  const [networks, platformComponents] = await Promise.all([
    Promise.all(STATUS_PAGE_NETWORKS.map((n) => buildNetworkStatus(n))),
    probePlatformComponents(),
  ]);

  const resolved = networks.filter((n): n is NetworkStatus => n !== null);
  const platformStatus = rollupPublicStatus(platformComponents.map((c) => c.status));
  const overall = computeOverallStatus([
    ...resolved.map((n) => n.status),
    platformStatus,
  ]);

  return {
    generatedAt: new Date().toISOString(),
    overall,
    networks: resolved,
    platform: { status: platformStatus, components: platformComponents },
  };
}

/**
 * Last overall status this process notified subscribers about (#642).
 * Module-level (per-instance), same semantics as the in-process payload
 * cache: transitions are detected on rebuild, and delivery failures are
 * swallowed so notification problems can never break the status page.
 */
let lastNotifiedOverall: OverallStatus | null = null;

/** Test hook: reset the transition baseline between suites. */
export function _resetStatusTransitionBaselineForTesting(): void {
  lastNotifiedOverall = null;
}

/** Cached payload for the public surfaces (30 s in-process TTL). */
export async function buildStatusPagePayload(): Promise<StatusPagePayload> {
  const cached = memGet<StatusPagePayload>(STATUS_PAGE_CACHE_KEY);
  if (cached) return cached;
  const payload = await buildStatusPagePayloadUncached();

  // #642: fan overall-status transitions out to verified subscribers.
  // Fire-and-forget — the page must never wait on (or fail because of)
  // notification delivery.
  if (lastNotifiedOverall !== null && lastNotifiedOverall !== payload.overall) {
    const previous = lastNotifiedOverall;
    void notifyStatusTransition(previous, payload).catch((err) =>
      logger.warn('Status page: subscriber notification failed', { error: String(err) }),
    );
  }
  lastNotifiedOverall = payload.overall;

  memSet(STATUS_PAGE_CACHE_KEY, payload, STATUS_PAGE_CACHE_TTL_SECONDS);
  return payload;
}

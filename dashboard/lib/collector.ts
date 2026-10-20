import { query, Node, NodeMetric, withTransaction } from './db';
import { queryPrometheus, PROMETHEUS_QUERIES } from './prometheus';
import { resolveTimeHostError } from './public-host';
import { guardedFetch, GuardedFetchRefusedError } from './guarded-fetch';
// #690: publish self-monitoring samples (cycle duration, DB write latency,
// error counters) after every collection tick.
import { recordSelfMetric, SELF_METRIC } from './self-monitor';
import { recordCollectorCycle, recordCollectorErrors } from './metrics';
// #810: one circuit breaker per node RPC host — a single unresponsive node
// must never throttle collection for the rest of the fleet.
import { getNodeRpcBreaker } from './outbound-breakers';
import { CircuitBreakerError, CircuitState } from './circuit-breaker';
// #1142: comma-separated RPC_URL => ranked failover across the list.
import { parseUrlList, rankEndpoints, recordActiveEndpoint } from './rpc-endpoint-pool';
import { insertDynamicRow, latestHealthInputsLast5m } from '@/lib/db/queries/node-metrics-internal';

const RPC_URL = process.env.RPC_URL || 'http://127.0.0.1:8989';
const COLLECTOR_INTERVAL = parseInt(process.env.COLLECTOR_INTERVAL || '30000'); // 30 seconds
const HEALTH_INTERVAL = parseInt(process.env.HEALTH_INTERVAL || '300000'); // 5 minutes

interface RPCResponse {
  jsonrpc: string;
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

interface NodeInfo {
  name: string;
  id: string;
  ip: string;
  ports: { discovery: number; listener: number };
  listenAddr: string;
  protocols: Record<string, unknown>;
}

interface SyncStatus {
  currentBlock: string;
  highestBlock: string;
  startingBlock: string;
  pulledStates: string;
  knownStates: string;
}

interface TxPoolStatus {
  pending: Record<string, unknown>;
  queued: Record<string, unknown>;
}

interface PeerInfo {
  enode: string;
  id: string;
  name: string;
  network: {
    localAddress: string;
    remoteAddress: string;
    inbound: boolean;
    trusted: boolean;
    static: boolean;
  };
  protocols: Record<string, { version: number; name: string }>;
}

// Track previous metrics for incident detection (bounded to prevent memory leaks)
const MAX_TRACKED_NODES = 1000;
const previousMetrics = new Map<string, NodeMetric & { count: number }>();

// Normalise a host/URL value to a full http:// endpoint.
// Handles bare IPs ("1.2.3.4"), IP:port ("1.2.3.4:8545"),
// and already-full URLs ("http://1.2.3.4:8545").
function normalizeRpcUrl(raw: string, defaultPort = 8545): string {
  if (!raw) return raw;
  if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
  // bare IP or IP:port — add scheme
  const hasPort = raw.includes(':');
  return `http://${raw}${hasPort ? '' : `:${defaultPort}`}`;
}

/** Marks a transport-level failure (vs. a JSON-RPC error, which is a normal null result). */
const RPC_FAILED = Symbol('rpc-failed');

async function rpcCall(method: string, params: unknown[] = [], url: string = RPC_URL, opts: { nodeSupplied?: boolean } = {}): Promise<unknown> {
  // #1142: a single URL (every node.host, and the usual RPC_URL) takes the
  // exact pre-existing path. Only a comma list fans out. Every attempt goes
  // through rpcCallOnce, so the #965 guard and per-URL breaker apply per entry.
  const list = url.includes(',') ? parseUrlList(url) : [];
  if (list.length > 1) {
    const ranked = rankEndpoints(list.map(normalizeRpcUrl), undefined, (u) => getNodeRpcBreaker(u).getState() === CircuitState.OPEN);
    for (const candidate of ranked) {
      const out = await rpcCallOnce(method, params, candidate, opts);
      if (out !== RPC_FAILED) {
        recordActiveEndpoint('collector', candidate);
        return out;
      }
    }
    console.error(`RPC ${method}: all ${list.length} endpoints failed`);
    return null;
  }
  const out = await rpcCallOnce(method, params, url, opts);
  return out === RPC_FAILED ? null : out;
}

async function rpcCallOnce(method: string, params: unknown[], url: string, opts: { nodeSupplied?: boolean }): Promise<unknown> {
  const normalizedUrl = normalizeRpcUrl(url);
  try {
    // #810 — per-host breaker: a network error, timeout, or a non-JSON
    // error body (e.g. a gateway's HTML/plaintext 502 page) throws below and
    // counts against it. A well-formed JSON-RPC error response means the
    // endpoint is reachable and healthy — that's an application-level
    // result, not an infra failure, so it must not trip the breaker and is
    // returned as `null` exactly as before.
    return await getNodeRpcBreaker(normalizedUrl).execute(async () => {
      const fetchInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
        signal: AbortSignal.timeout(5000),
      };
      // #965: node-supplied hosts go through guardedFetch — it re-screens
      // the resolved host at fetch time (lib/public-host.ts's
      // resolveTimeHostError, the DNS-rebinding re-check) and refuses
      // redirects (#605: a node-supplied host must not 302 to an internal
      // address and have it followed). This is the shared implementation of
      // the redirect/screening logic that used to be hand-rolled here.
      const res = opts.nodeSupplied
        ? await guardedFetch(normalizedUrl, { ...fetchInit, context: `RPC ${method}` })
        : await fetch(normalizedUrl, { ...fetchInit, redirect: 'follow' });
      const data: RPCResponse = await res.json();
      if (data.error) {
        console.error(`RPC error for ${method}:`, data.error.message);
        return null;
      }
      return data.result;
    });
  } catch (error) {
    if (error instanceof GuardedFetchRefusedError) {
      // Already logged loudly (host + reason) inside guardedFetch — just
      // fail this call rather than double-logging a generic message.
      return RPC_FAILED;
    }
    if (error instanceof CircuitBreakerError) {
      console.error(`RPC circuit breaker OPEN for ${normalizedUrl} — skipping ${method} (retry in ${error.retryAfterMs}ms)`);
    } else {
      console.error(`RPC call failed for ${method}:`, error);
    }
    return RPC_FAILED;
  }
}

async function getActiveNodes(): Promise<Node[]> {
  // Only poll nodes that have a valid RPC host URL configured.
  // Nodes with empty/null host use SkyOne agent heartbeats exclusively — polling them
  // with a broken URL would insert block_height=0 rows that overwrite real heartbeat data.
  const result = await query<Node>(
    "SELECT * FROM skynet.nodes WHERE is_active = true AND host IS NOT NULL AND host != ''"
  );
  return result.rows;
}

async function collectNodeMetrics(node: Node): Promise<Partial<NodeMetric> | null> {
  const startTime = Date.now();

  // #605: resolve-time SSRF re-check. Registration validated the host STRING
  // (lib/public-host.ts), but a public hostname can resolve to a private IP —
  // re-check the DNS answers at fetch time, before any RPC goes out.
  try {
    const hostname = new URL(normalizeRpcUrl(node.host)).hostname;
    const hostErr = await resolveTimeHostError(hostname);
    if (hostErr) {
      console.warn(`Skipping metrics collection for node ${node.name ?? node.id}: ${hostErr}`);
      return null;
    }
  } catch {
    return null; // unparseable host — nothing safe to fetch
  }

  try {
    // Collect RPC data in parallel
    const [
      blockNumber,
      syncing,
      peers,
      nodeInfo,
      txPool,
      gasPrice,
    ] = await Promise.all([
      rpcCall('eth_blockNumber', [], node.host, { nodeSupplied: true }) as Promise<string | null>,
      rpcCall('eth_syncing', [], node.host, { nodeSupplied: true }) as Promise<SyncStatus | boolean | null>,
      rpcCall('admin_peers', [], node.host, { nodeSupplied: true }) as Promise<PeerInfo[] | null>,
      rpcCall('admin_nodeInfo', [], node.host, { nodeSupplied: true }) as Promise<NodeInfo | null>,
      rpcCall('txpool_status', [], node.host, { nodeSupplied: true }) as Promise<TxPoolStatus | null>,
      rpcCall('eth_gasPrice', [], node.host, { nodeSupplied: true }) as Promise<string | null>,
    ]);

    const rpcLatency = Date.now() - startTime;

    // Parse block height
    const blockHeight = blockNumber ? parseInt(blockNumber, 16) : null;
    
    // Parse sync status
    let syncPercent: number | null = null;
    let isSyncing = false;
    if (typeof syncing === 'boolean') {
      isSyncing = syncing;
      syncPercent = syncing ? 0 : 100;
    } else if (syncing && typeof syncing === 'object') {
      isSyncing = true;
      const current = parseInt(syncing.currentBlock, 16);
      const highest = parseInt(syncing.highestBlock, 16);
      if (highest > 0) {
        syncPercent = Math.min(100, (current / highest) * 100);
      }
    }

    // Parse peer count
    const peerCount = Array.isArray(peers) ? peers.length : null;

    // Parse tx pool
    const txPending = txPool?.pending ? Object.keys(txPool.pending).length : null;
    const txQueued = txPool?.queued ? Object.keys(txPool.queued).length : null;

    // Parse gas price (in wei, convert to gwei)
    const gasPriceGwei = gasPrice ? parseInt(gasPrice, 16) / 1e9 : null;

    // Get Prometheus metrics if available
    const prometheusMetrics = await queryPrometheusNodeMetrics(node);

    return {
      node_id: node.id,
      block_height: blockHeight,
      sync_percent: syncPercent,
      peer_count: peerCount,
      is_syncing: isSyncing,
      rpc_latency_ms: rpcLatency,
      tx_pool_pending: txPending,
      tx_pool_queued: txQueued,
      gas_price: gasPriceGwei ? BigInt(Math.floor(gasPriceGwei * 1e9)) : null,
      client_version: nodeInfo?.name || null,
      protocol_version: nodeInfo?.protocols?.eth ? String(nodeInfo.protocols.eth) : null,
      ...prometheusMetrics,
    };
  } catch (error) {
    console.error(`Failed to collect metrics for node ${node.name}:`, error);
    return null;
  }
}

async function queryPrometheusNodeMetrics(node: Node): Promise<Partial<NodeMetric>> {
  const metrics: Partial<NodeMetric> = {};
  
  try {
    const [
      cpuPercent,
      memoryUsed,
      memoryTotal,
      diskUsed,
      diskTotal,
      txPendingProm,
      txQueuedProm,
    ] = await Promise.all([
      queryPrometheus(PROMETHEUS_QUERIES.cpuUsage),
      queryPrometheus(PROMETHEUS_QUERIES.memoryUsed),
      queryPrometheus(PROMETHEUS_QUERIES.memoryTotal),
      queryPrometheus(PROMETHEUS_QUERIES.diskUsed),
      queryPrometheus(PROMETHEUS_QUERIES.diskTotal),
      queryPrometheus(PROMETHEUS_QUERIES.txPending),
      queryPrometheus(PROMETHEUS_QUERIES.txQueued),
    ]);

    if (cpuPercent !== null) metrics.cpu_percent = cpuPercent;
    if (memoryTotal && memoryTotal > 0) {
      metrics.memory_percent = (memoryUsed || 0) / memoryTotal * 100;
    }
    if (diskTotal && diskTotal > 0) {
      metrics.disk_percent = (diskUsed || 0) / diskTotal * 100;
      metrics.disk_used_gb = (diskUsed || 0) / (1024 * 1024 * 1024);
      metrics.disk_total_gb = diskTotal / (1024 * 1024 * 1024);
    }
    if (txPendingProm !== null) metrics.tx_pool_pending = Math.floor(txPendingProm);
    if (txQueuedProm !== null) metrics.tx_pool_queued = Math.floor(txQueuedProm);
  } catch (error) {
    console.error('Prometheus query error:', error);
  }

  return metrics;
}

async function detectIncidents(node: Node, metric: Partial<NodeMetric>): Promise<void> {
  const incidents: Array<{
    type: string;
    severity: 'critical' | 'warning' | 'info';
    title: string;
    description: string;
    suggested_fix?: string;
  }> = [];

  // Check for peer drop
  if (metric.peer_count !== null && metric.peer_count !== undefined && metric.peer_count < 3) {
    incidents.push({
      type: 'peer_drop',
      severity: 'critical',
      title: 'Peer Count Critical',
      description: `Node has only ${metric.peer_count} peers (threshold: 3)`,
      suggested_fix: 'Check network connectivity and add static peers',
    });
  }

  // Check for disk pressure
  if (metric.disk_percent !== null && metric.disk_percent !== undefined && metric.disk_percent > 85) {
    incidents.push({
      type: 'disk_pressure',
      severity: 'warning',
      title: 'Disk Usage High',
      description: `Disk usage at ${(metric.disk_percent ?? 0).toFixed(1)}% (threshold: 85%)`,
      suggested_fix: 'Run database compaction or prune old state',
    });
  }

  // Check for memory pressure
  if (metric.memory_percent !== null && metric.memory_percent !== undefined && metric.memory_percent > 90) {
    incidents.push({
      type: 'memory_high',
      severity: 'warning',
      title: 'Memory Usage High',
      description: `Memory usage at ${(metric.memory_percent ?? 0).toFixed(1)}% (threshold: 90%)`,
      suggested_fix: 'Consider increasing system memory or restarting node',
    });
  }

  // Check for sync stall (block height unchanged for 3+ checks)
  const prev = previousMetrics.get(node.id);
  if (prev && metric.block_height !== null) {
    if (prev.block_height === metric.block_height && prev.count >= 3) {
      incidents.push({
        type: 'sync_stall',
        severity: 'critical',
        title: 'Sync Stall Detected',
        description: `Block height stuck at #${metric.block_height} for ${prev.count * 30} seconds`,
        suggested_fix: 'Check peer connections and restart sync',
      });
    }
  }

  // Insert incidents if not already active
  for (const incident of incidents) {
    const existing = await query(
      `SELECT id FROM skynet.incidents 
       WHERE node_id = $1 AND type = $2 AND status = 'active'`,
      [node.id, incident.type]
    );

    if (existing.rowCount === 0) {
      await query(
        `INSERT INTO skynet.incidents 
         (node_id, type, severity, title, description, suggested_fix, auto_detected)
         VALUES ($1, $2, $3, $4, $5, $6, true)`,
        [node.id, incident.type, incident.severity, incident.title, incident.description, incident.suggested_fix || null]
      );
      console.log(`[Collector] Created incident: ${incident.title} for ${node.name}`);
    }
  }
}

async function updatePreviousMetrics(nodeId: string, metric: Partial<NodeMetric>): Promise<void> {
  const prev = previousMetrics.get(nodeId);
  const blockHeight = metric.block_height ?? null;
  
  if (prev && blockHeight !== null) {
    if (prev.block_height === blockHeight) {
      prev.count++;
    } else {
      prev.block_height = blockHeight;
      prev.count = 0;
    }
  } else {
    // Evict oldest entries if at capacity to prevent unbounded memory growth
    if (previousMetrics.size >= MAX_TRACKED_NODES) {
      const firstKey = previousMetrics.keys().next().value;
      if (firstKey) previousMetrics.delete(firstKey);
    }
    previousMetrics.set(nodeId, { ...metric as NodeMetric, count: 0 });
  }
}

async function insertMetrics(metric: Partial<NodeMetric>): Promise<void> {
  const columns = Object.keys(metric).filter(k => metric[k as keyof typeof metric] !== undefined);
  const values = columns.map(k => metric[k as keyof typeof metric]);
  await insertDynamicRow(query, columns, values);
}

async function collectAndStoreMetrics(): Promise<void> {
  const cycleStart = Date.now();
  const nodes = await getActiveNodes();
  console.log(`[Collector] Collecting metrics for ${nodes.length} nodes...`);

  // #690: per-cycle self-monitoring tallies.
  let nodesCollected = 0;
  let nodesFailed = 0;
  let maxDbWriteLatencyMs = 0;

  for (const node of nodes) {
    const metric = await collectNodeMetrics(node);
    if (metric) {
      const writeStart = Date.now();
      await insertMetrics(metric);
      maxDbWriteLatencyMs = Math.max(maxDbWriteLatencyMs, Date.now() - writeStart);
      await detectIncidents(node, metric);
      await updatePreviousMetrics(node.id, metric);
      nodesCollected++;
      console.log(`[Collector] Metrics collected for ${node.name}: height=${metric.block_height}, peers=${metric.peer_count}`);
    } else {
      nodesFailed++;
      console.warn(`[Collector] Failed to collect metrics for ${node.name}`);
    }
  }

  // #690: who watches the watcher — publish cycle outcome so the /api/v1/health
  // beacon and the self-monitoring panel can see collector liveness, DB write
  // latency and error rates. Never let this break the collector itself.
  cycleCount++;
  errorCount += nodesFailed;
  try {
    recordCollectorCycle();
    recordCollectorErrors(nodesFailed);
    await Promise.all([
      recordSelfMetric(SELF_METRIC.COLLECTOR_LAST_CYCLE, Date.now() - cycleStart, {
        nodes_collected: nodesCollected,
        nodes_failed: nodesFailed,
      }),
      recordSelfMetric(SELF_METRIC.COLLECTOR_DB_WRITE_LATENCY, maxDbWriteLatencyMs),
      recordSelfMetric(SELF_METRIC.COLLECTOR_CYCLES_TOTAL, cycleCount),
      recordSelfMetric(SELF_METRIC.COLLECTOR_ERRORS_TOTAL, errorCount),
    ]);
  } catch (err) {
    console.warn('[Collector] Failed to record self-monitoring samples:', err);
  }
}

export interface NetworkHealthNodeRow {
  health_status: 'healthy' | 'degraded' | 'offline';
  block_height: number | string;
  sync_percent: number | string;
  peer_count: number | string;
  rpc_latency_ms: number | string;
}

export interface NetworkHealthAggregate {
  total_nodes: number;
  healthy_nodes: number;
  degraded_nodes: number;
  offline_nodes: number;
  total_peers: number;
  avg_block_height: number;
  max_block_height: number;
  avg_sync_percent: number;
  avg_rpc_latency_ms: number;
}

function numericValue(value: number | string | null | undefined): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return value;
  const parsed = Number(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function aggregateNetworkHealth(rows: NetworkHealthNodeRow[]): NetworkHealthAggregate {
  let total_nodes = 0;
  let healthy_nodes = 0;
  let degraded_nodes = 0;
  let offline_nodes = 0;
  let total_peers = 0;
  let sum_block_height = 0;
  let max_block_height = 0;
  let sum_sync_percent = 0;
  let sum_rpc_latency_ms = 0;

  for (const row of rows) {
    total_nodes++;
    if (row.health_status === 'healthy') healthy_nodes++;
    else if (row.health_status === 'degraded') degraded_nodes++;
    else if (row.health_status === 'offline') offline_nodes++;

    const blockHeight = numericValue(row.block_height);
    const peerCount = numericValue(row.peer_count);
    const syncPercent = numericValue(row.sync_percent);
    const rpcLatency = numericValue(row.rpc_latency_ms);

    total_peers += peerCount;
    sum_block_height += blockHeight;
    if (blockHeight > max_block_height) max_block_height = blockHeight;
    sum_sync_percent += syncPercent;
    sum_rpc_latency_ms += rpcLatency;
  }

  return {
    total_nodes,
    healthy_nodes,
    degraded_nodes,
    offline_nodes,
    total_peers,
    avg_block_height: total_nodes > 0 ? Math.round(sum_block_height / total_nodes) : 0,
    max_block_height,
    avg_sync_percent: total_nodes > 0 ? sum_sync_percent / total_nodes : 0,
    avg_rpc_latency_ms: total_nodes > 0 ? Math.round(sum_rpc_latency_ms / total_nodes) : 0,
  };
}

async function calculateNetworkHealth(): Promise<void> {
  console.log('[Collector] Calculating network health...');

  const result = await latestHealthInputsLast5m((s) => query<NetworkHealthNodeRow>(s));

  if (!result.rowCount || result.rowCount === 0) {
    return;
  }

  const agg = aggregateNetworkHealth(result.rows);

  const healthScore = agg.total_nodes > 0
    ? Math.round((agg.healthy_nodes / agg.total_nodes) * 100)
    : 0;

  await query(`
    INSERT INTO skynet.network_health
      (health_score, total_nodes, healthy_nodes, degraded_nodes, offline_nodes,
       total_peers, avg_block_height, max_block_height, avg_sync_percent, avg_rpc_latency_ms)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
  `, [
    healthScore,
    agg.total_nodes,
    agg.healthy_nodes,
    agg.degraded_nodes,
    agg.offline_nodes,
    agg.total_peers,
    agg.avg_block_height,
    agg.max_block_height,
    agg.avg_sync_percent,
    agg.avg_rpc_latency_ms,
  ]);

  console.log(`[Collector] Network health: ${healthScore}/100 (${agg.healthy_nodes}/${agg.total_nodes} healthy)`);
}

// Collector state
let isRunning = false;
// #690: cumulative self-monitoring counters (since process start).
let cycleCount = 0;
let errorCount = 0;
let metricsInterval: NodeJS.Timeout | null = null;
let healthInterval: NodeJS.Timeout | null = null;
// #449: collectAndStoreMetrics iterates nodes sequentially (up to ~5s RPC
// timeout each); with many nodes a run can outlive COLLECTOR_INTERVAL and
// ticks would pile up concurrently. Skip a tick while the previous one runs.
let metricsTickInFlight = false;
let healthTickInFlight = false;

function runMetricsTick(): void {
  if (metricsTickInFlight) return;
  metricsTickInFlight = true;
  collectAndStoreMetrics()
    .catch(console.error)
    .finally(() => { metricsTickInFlight = false; });
}

function runHealthTick(): void {
  if (healthTickInFlight) return;
  healthTickInFlight = true;
  calculateNetworkHealth()
    .catch(console.error)
    .finally(() => { healthTickInFlight = false; });
}

export function startCollector(): void {
  if (isRunning) {
    console.log('[Collector] Already running');
    return;
  }

  isRunning = true;
  console.log(`[Collector] Starting with ${COLLECTOR_INTERVAL}ms interval`);

  // Initial collection
  runMetricsTick();
  runHealthTick();

  // Schedule periodic collections
  metricsInterval = setInterval(runMetricsTick, COLLECTOR_INTERVAL);

  healthInterval = setInterval(runHealthTick, HEALTH_INTERVAL);
}

export function stopCollector(): void {
  if (!isRunning) {
    console.log('[Collector] Not running');
    return;
  }

  isRunning = false;
  if (metricsInterval) { clearInterval(metricsInterval); metricsInterval = null; }
  if (healthInterval) { clearInterval(healthInterval); healthInterval = null; }
  previousMetrics.clear();
  console.log('[Collector] Stopped');
}

export function getCollectorStatus(): {
  running: boolean;
  metricsInterval: number;
  healthInterval: number;
  cyclesTotal: number;
  errorsTotal: number;
} {
  return {
    running: isRunning,
    metricsInterval: COLLECTOR_INTERVAL,
    healthInterval: HEALTH_INTERVAL,
    cyclesTotal: cycleCount, // #690
    errorsTotal: errorCount, // #690
  };
}

// Export for manual triggering
export { collectAndStoreMetrics, calculateNetworkHealth };

// #810 — exported for tests: verifies the per-node RPC circuit breaker
// (opens after N failures, HALF_OPEN retry, graceful null-degradation)
// without standing up the full collectAndStoreMetrics pipeline (DB,
// Prometheus, self-monitor).
export { rpcCall as _rpcCallForTests, normalizeRpcUrl as _normalizeRpcUrlForTests };

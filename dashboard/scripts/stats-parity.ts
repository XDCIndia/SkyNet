/**
 * stats-parity.ts — T15 retirement-gate parity checker (issue #479)
 *
 * Compares SkyNet's consolidated ethstats view (skynet.v_stats_nodes) against
 * the legacy XDCStats/eth-netstats server to decide when the legacy server can
 * be retired.
 *
 * Read-only against both systems — this script never writes to the DB or the
 * legacy server.
 *
 * Usage:
 *   npx tsx dashboard/scripts/stats-parity.ts [options]
 *   (from dashboard/: npx tsx scripts/stats-parity.ts — or: npm run stats:parity)
 *
 * Options:
 *   --window <ms>        legacy snapshot collection window (default 20000,
 *                        env PARITY_WINDOW_MS) — legacy pushes periodically
 *   --chain <id>         only compare SkyNet nodes on this chain id
 *   --height-skew <n>    allowed block-height skew between snapshot moments
 *                        (default 0 = exact, env HEIGHT_SKEW)
 *   --json               stdout emits the JSON report only (no table)
 *   --help               show usage
 *
 * Env:
 *   DATABASE_URL               (required) Postgres connection string
 *   XDCSTATS_WS_URL            legacy server URL
 *                              (default ws://45.82.64.150:3000/primus/,
 *                              same endpoint as lib/ethstats-scraper.ts)
 *   PEERS_TOLERANCE            max |Δ peers|          (default 3)
 *   LATENCY_MS_TOLERANCE       max |Δ latency ms|     (default 150)
 *   UPTIME_PCT_TOLERANCE       max |Δ uptime %|       (default 1.0)
 *   PROPAGATION_MS_TOLERANCE   max |Δ propagation ms| (default 2000)
 *                              over-tolerance propagation = warning only
 *                              (timing-sensitive: clock skew / sampling)
 *
 * Exit codes:
 *   0 — node sets match 1:1 AND all exact/tolerance checks pass
 *       (propagation over-tolerance is a warning, not a failure)
 *   1 — parity failed (unmatched nodes or out-of-tolerance metrics)
 *   2 — connection / setup error (no DATABASE_URL, DB error, legacy WS error)
 *
 * Output:
 *   - human-readable table on stdout (unless --json)
 *   - JSON report at dashboard/reports/parity-<timestamp>.json
 *   - structured JSON-lines progress logs on stderr
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import WebSocket from 'ws';

// =============================================================================
// Types
// =============================================================================

/** Normalised per-node snapshot from either side of the comparison. */
export interface NodeSnapshot {
  name: string;
  blockHeight?: number;
  peers?: number;
  latencyMs?: number;
  uptimePct?: number;
  propagationMs?: number;
}

export interface Tolerances {
  /** allowed block-height skew (0 = exact match required) */
  heightSkew: number;
  /** max |Δ peers| */
  peers: number;
  /** max |Δ latency ms| */
  latencyMs: number;
  /** max |Δ uptime percent| */
  uptimePct: number;
  /** max |Δ propagation ms| — over-tolerance is a WARNING, not a failure */
  propagationMs: number;
}

export type MetricName = 'height' | 'peers' | 'latency' | 'uptime' | 'propagation';
export type MetricStatus = 'pass' | 'fail' | 'warn' | 'skip';

export interface MetricDiff {
  metric: MetricName;
  xdcstats?: number;
  skynet?: number;
  delta?: number;
  status: MetricStatus;
  note?: string;
}

export interface NodeDiff {
  name: string;
  metrics: MetricDiff[];
  /** worst status across metrics: fail > warn > pass > skip */
  status: 'pass' | 'warn' | 'fail';
}

export interface ParityReport {
  generatedAt: string;
  config: {
    xdcstatsUrl: string;
    windowMs: number;
    chainId?: number;
    tolerances: Tolerances;
  };
  snapshots: {
    xdcstats: { nodeCount: number; messagesProcessed: number; durationMs: number };
    skynet: { nodeCount: number };
  };
  summary: {
    matched: number;
    onlyInXdcStats: number;
    onlyInSkynet: number;
    metrics: Record<MetricName, Record<MetricStatus, number>>;
  };
  nodes: NodeDiff[];
  onlyInXdcStats: string[];
  onlyInSkynet: string[];
  verdict: 'pass' | 'fail';
}

// =============================================================================
// Pure diff logic (exported for unit-style checks)
// =============================================================================

export const DEFAULT_TOLERANCES: Tolerances = {
  heightSkew: 0,
  peers: 3,
  latencyMs: 150,
  uptimePct: 1.0,
  propagationMs: 2000,
};

function diffMetric(
  metric: MetricName,
  a: number | undefined,
  b: number | undefined,
  tolerance: number,
  overIsWarning = false
): MetricDiff {
  if (a === undefined || a === null || b === undefined || b === null) {
    return {
      metric,
      xdcstats: a,
      skynet: b,
      status: 'skip',
      note: 'missing on one side',
    };
  }
  const delta = b - a;
  const abs = Math.abs(delta);
  let status: MetricStatus = 'pass';
  let note: string | undefined;
  if (abs > tolerance) {
    status = overIsWarning ? 'warn' : 'fail';
    note = overIsWarning
      ? 'over tolerance — explained candidate (clock skew / sampling), not a hard failure'
      : `over tolerance (|Δ| ${abs} > ${tolerance})`;
  }
  return { metric, xdcstats: a, skynet: b, delta, status, note };
}

/**
 * Compare a single node present on both sides.
 *   a = legacy XDCStats snapshot, b = SkyNet snapshot.
 * Height uses tolerances.heightSkew (default 0 → exact match required).
 * Propagation over-tolerance degrades to 'warn' (never 'fail').
 */
export function diffNodes(a: NodeSnapshot, b: NodeSnapshot, t: Tolerances): NodeDiff {
  const metrics: MetricDiff[] = [
    diffMetric('height', a.blockHeight, b.blockHeight, t.heightSkew),
    diffMetric('peers', a.peers, b.peers, t.peers),
    diffMetric('latency', a.latencyMs, b.latencyMs, t.latencyMs),
    diffMetric('uptime', a.uptimePct, b.uptimePct, t.uptimePct),
    diffMetric('propagation', a.propagationMs, b.propagationMs, t.propagationMs, true),
  ];
  let status: NodeDiff['status'] = 'pass';
  for (const m of metrics) {
    if (m.status === 'fail') status = 'fail';
    else if (m.status === 'warn' && status !== 'fail') status = 'warn';
  }
  return { name: b.name || a.name, metrics, status };
}

/**
 * Match both node sets 1:1 by name and diff every matched pair.
 * Pure — no I/O. Returns matched diffs plus the unmatched names on each side.
 */
export function compareNodeSets(
  xdcstatsNodes: NodeSnapshot[],
  skynetNodes: NodeSnapshot[],
  tolerances: Tolerances
): { nodes: NodeDiff[]; onlyInXdcStats: string[]; onlyInSkynet: string[] } {
  const skynetByName = new Map(skynetNodes.map((n) => [n.name, n]));
  const xdcByName = new Map(xdcstatsNodes.map((n) => [n.name, n]));

  const nodes: NodeDiff[] = [];
  for (const [name, a] of xdcByName) {
    const b = skynetByName.get(name);
    if (b) nodes.push(diffNodes(a, b, tolerances));
  }
  nodes.sort((x, y) => x.name.localeCompare(y.name));

  const onlyInXdcStats = [...xdcByName.keys()].filter((n) => !skynetByName.has(n)).sort();
  const onlyInSkynet = [...skynetByName.keys()].filter((n) => !xdcByName.has(n)).sort();
  return { nodes, onlyInXdcStats, onlyInSkynet };
}

// =============================================================================
// Legacy XDCStats snapshot (scraper approach from lib/ethstats-scraper.ts)
// =============================================================================

const DEFAULT_XDCSTATS_WS_URL = 'ws://45.82.64.150:3000/primus/';

interface LegacySnapshot {
  nodes: NodeSnapshot[];
  messagesProcessed: number;
  durationMs: number;
}

/**
 * Connect to the legacy eth-netstats server (primus WebSocket, spoofed Origin)
 * and collect the public node list for `windowMs`. Same wire format as
 * lib/ethstats-scraper.ts: { action, data: { id, stats?, block?, latency? } }.
 * Rejects on connection error so the caller can exit 2.
 */
function snapshotLegacy(wsUrl: string, windowMs: number): Promise<LegacySnapshot> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const nodes = new Map<string, NodeSnapshot>();
    let msgCount = 0;
    let settled = false;

    const url = wsUrl + (wsUrl.includes('?') ? '&' : '?') + '_primuscb=' + Date.now() + '-0';
    const ws = new WebSocket(url, {
      headers: {
        Origin: 'https://stats.xinfin.network',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      },
      handshakeTimeout: 8000,
    });

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      resolve({
        nodes: [...nodes.values()].sort((a, b) => a.name.localeCompare(b.name)),
        messagesProcessed: msgCount,
        durationMs: Date.now() - startedAt,
      });
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      reject(err);
    };

    // Collection window starts on open; a hard cap covers a silent server.
    let timer: NodeJS.Timeout;
    ws.on('open', () => {
      timer = setTimeout(finish, windowMs);
    });
    timer = setTimeout(fail, windowMs + 10_000, new Error('legacy WS handshake timeout'));

    ws.on('message', (data: Buffer | string) => {
      msgCount++;
      try {
        const msg = JSON.parse(data.toString());
        const action = msg.action;
        const id = msg.data?.id;
        if (!id) return;

        let node = nodes.get(id);
        if (!node) {
          node = { name: id };
          nodes.set(id, node);
        }

        switch (action) {
          case 'stats': {
            const s = msg.data.stats;
            if (s) {
              node.peers = parseInt(s.peers, 10) || 0;
              node.latencyMs = parseInt(s.latency, 10) || 0;
              node.uptimePct = parseInt(s.uptime, 10) || 0;
            }
            break;
          }
          case 'block': {
            const b = msg.data.block;
            if (b && b.number !== undefined) node.blockHeight = Number(b.number) || 0;
            break;
          }
          case 'latency': {
            const l = msg.data.latency;
            if (l !== undefined) node.latencyMs = parseInt(l, 10) || 0;
            break;
          }
        }
      } catch {
        // Non-JSON primus frames (primus::ping etc.)
      }
    });

    ws.on('error', fail);
  });
}

// =============================================================================
// SkyNet snapshot (read-only SELECT)
// =============================================================================

interface SkynetRow {
  name: string;
  block_height: string | number | null;
  peer_count: number | null;
  rpc_latency_ms: number | null;
  uptime_percent: string | number | null;
  propagation_ms: string | number | null;
}

async function snapshotSkynet(pool: Pool, chainId?: number): Promise<NodeSnapshot[]> {
  const sql = `
    SELECT name, block_height, peer_count, rpc_latency_ms, uptime_percent, propagation_ms
    FROM skynet.v_stats_nodes
    ${chainId !== undefined ? 'WHERE chain_id = $1' : ''}
    ORDER BY name`;
  const res = await pool.query<SkynetRow>(sql, chainId !== undefined ? [chainId] : []);
  return res.rows.map((r) => ({
    name: r.name,
    blockHeight: r.block_height === null ? undefined : Number(r.block_height),
    peers: r.peer_count ?? undefined,
    latencyMs: r.rpc_latency_ms ?? undefined,
    uptimePct: r.uptime_percent === null ? undefined : Number(r.uptime_percent),
    propagationMs: r.propagation_ms === null ? undefined : Number(r.propagation_ms),
  }));
}

// =============================================================================
// CLI plumbing
// =============================================================================

function log(event: string, extra: Record<string, unknown> = {}): void {
  process.stderr.write(
    JSON.stringify({ ts: new Date().toISOString(), service: 'stats-parity', event, ...extra }) + '\n'
  );
}

function envNum(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`env ${name} must be a number, got "${v}"`);
  return n;
}

interface CliOptions {
  windowMs: number;
  chainId?: number;
  heightSkew: number;
  jsonOnly: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    windowMs: envNum('PARITY_WINDOW_MS', 20_000),
    chainId: undefined,
    heightSkew: envNum('HEIGHT_SKEW', DEFAULT_TOLERANCES.heightSkew),
    jsonOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`option ${arg} requires a value`);
      return v;
    };
    switch (arg) {
      case '--window':
        opts.windowMs = Number(next());
        break;
      case '--chain':
        opts.chainId = Number(next());
        break;
      case '--height-skew':
        opts.heightSkew = Number(next());
        break;
      case '--json':
        opts.jsonOnly = true;
        break;
      case '--help':
      case '-h':
        process.stderr.write(
          'Usage: npx tsx dashboard/scripts/stats-parity.ts [--window ms] [--chain id] [--height-skew n] [--json]\n'
        );
        process.exit(0);
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  for (const [k, v] of Object.entries({ window: opts.windowMs, chain: opts.chainId, heightSkew: opts.heightSkew })) {
    if (v !== undefined && Number.isNaN(v)) throw new Error(`--${k} must be a number`);
  }
  return opts;
}

function fmt(v: number | undefined): string {
  return v === undefined ? '—' : String(v);
}

function renderTable(report: ParityReport): string {
  const lines: string[] = [];
  lines.push('');
  lines.push('XDCStats ⇄ SkyNet parity report — ' + report.generatedAt);
  lines.push(
    `legacy: ${report.config.xdcstatsUrl} (${report.snapshots.xdcstats.nodeCount} nodes, ` +
      `${report.snapshots.xdcstats.messagesProcessed} msgs, ${report.snapshots.xdcstats.durationMs}ms window)`
  );
  lines.push(
    `skynet: skynet.v_stats_nodes (${report.snapshots.skynet.nodeCount} nodes` +
      (report.config.chainId !== undefined ? `, chain ${report.config.chainId}` : '') + ')'
  );
  const t = report.config.tolerances;
  lines.push(
    `tolerances: height skew ≤${t.heightSkew} | peers ±${t.peers} | latency ±${t.latencyMs}ms | ` +
      `uptime ±${t.uptimePct}% | propagation ±${t.propagationMs}ms (warn only)`
  );
  lines.push('');

  const header =
    'NODE'.padEnd(28) +
    'HEIGHT (xdc→sky)'.padEnd(22) +
    'PEERS Δ'.padEnd(10) +
    'LATENCY Δ'.padEnd(12) +
    'UPTIME Δ'.padEnd(11) +
    'PROPAG Δ'.padEnd(11) +
    'STATUS';
  lines.push(header);
  lines.push('-'.repeat(header.length));
  for (const n of report.nodes) {
    const m = Object.fromEntries(n.metrics.map((x) => [x.metric, x]));
    const cell = (d?: MetricDiff) =>
      d === undefined || d.status === 'skip' ? '—' : String(d.delta! >= 0 ? `+${d.delta}` : d.delta);
    lines.push(
      n.name.slice(0, 27).padEnd(28) +
        `${fmt(m.height?.xdcstats)}→${fmt(m.height?.skynet)}`.padEnd(22) +
        cell(m.peers).padEnd(10) +
        cell(m.latency).padEnd(12) +
        cell(m.uptime).padEnd(11) +
        cell(m.propagation).padEnd(11) +
        n.status.toUpperCase()
    );
  }
  lines.push('');

  if (report.onlyInXdcStats.length > 0) {
    lines.push(`only in XDCStats (${report.onlyInXdcStats.length}): ${report.onlyInXdcStats.join(', ')}`);
  }
  if (report.onlyInSkynet.length > 0) {
    lines.push(`only in SkyNet (${report.onlyInSkynet.length}): ${report.onlyInSkynet.join(', ')}`);
  }

  const s = report.summary;
  lines.push('');
  lines.push(
    `summary: matched=${s.matched} onlyInXdcStats=${s.onlyInXdcStats} onlyInSkynet=${s.onlyInSkynet}`
  );
  for (const metric of Object.keys(s.metrics) as MetricName[]) {
    const c = s.metrics[metric];
    lines.push(`  ${metric.padEnd(11)} pass=${c.pass} warn=${c.warn} fail=${c.fail} skip=${c.skip}`);
  }
  lines.push(`verdict: ${report.verdict.toUpperCase()}`);
  lines.push('');
  return lines.join('\n');
}

// =============================================================================
// Main
// =============================================================================

async function main(): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    log('arg_error', { message: (err as Error).message });
    return 2;
  }

  const DATABASE_URL = process.env.DATABASE_URL;
  if (!DATABASE_URL) {
    log('config_error', { message: 'DATABASE_URL environment variable is required' });
    return 2;
  }
  const xdcstatsUrl = process.env.XDCSTATS_WS_URL || DEFAULT_XDCSTATS_WS_URL;

  const tolerances: Tolerances = {
    heightSkew: opts.heightSkew,
    peers: envNum('PEERS_TOLERANCE', DEFAULT_TOLERANCES.peers),
    latencyMs: envNum('LATENCY_MS_TOLERANCE', DEFAULT_TOLERANCES.latencyMs),
    uptimePct: envNum('UPTIME_PCT_TOLERANCE', DEFAULT_TOLERANCES.uptimePct),
    propagationMs: envNum('PROPAGATION_MS_TOLERANCE', DEFAULT_TOLERANCES.propagationMs),
  };

  log('snapshot_start', { xdcstatsUrl, windowMs: opts.windowMs, chainId: opts.chainId });

  // 1. Legacy snapshot (read-only scrape)
  let legacy: LegacySnapshot;
  try {
    legacy = await snapshotLegacy(xdcstatsUrl, opts.windowMs);
  } catch (err) {
    log('xdcstats_error', { message: (err as Error).message });
    return 2;
  }
  log('snapshot_legacy_done', {
    nodes: legacy.nodes.length,
    messages: legacy.messagesProcessed,
    durationMs: legacy.durationMs,
  });
  if (legacy.nodes.length === 0) {
    log('xdcstats_error', { message: 'collected 0 nodes from legacy server — treating as unreachable/empty' });
    return 2;
  }

  // 2. SkyNet snapshot (read-only SELECT)
  const pool = new Pool({ connectionString: DATABASE_URL });
  let skynet: NodeSnapshot[];
  try {
    skynet = await snapshotSkynet(pool, opts.chainId);
  } catch (err) {
    log('skynet_db_error', { message: (err as Error).message });
    await pool.end().catch(() => undefined);
    return 2;
  }
  await pool.end().catch(() => undefined);
  log('snapshot_skynet_done', { nodes: skynet.length });

  // 3. Match + diff (pure)
  const { nodes, onlyInXdcStats, onlyInSkynet } = compareNodeSets(legacy.nodes, skynet, tolerances);

  const metricCounts = {} as Record<MetricName, Record<MetricStatus, number>>;
  for (const m of ['height', 'peers', 'latency', 'uptime', 'propagation'] as MetricName[]) {
    metricCounts[m] = { pass: 0, fail: 0, warn: 0, skip: 0 };
  }
  let anyFail = onlyInXdcStats.length > 0 || onlyInSkynet.length > 0;
  for (const n of nodes) {
    if (n.status === 'fail') anyFail = true;
    for (const md of n.metrics) metricCounts[md.metric][md.status]++;
  }

  const report: ParityReport = {
    generatedAt: new Date().toISOString(),
    config: { xdcstatsUrl, windowMs: opts.windowMs, chainId: opts.chainId, tolerances },
    snapshots: {
      xdcstats: {
        nodeCount: legacy.nodes.length,
        messagesProcessed: legacy.messagesProcessed,
        durationMs: legacy.durationMs,
      },
      skynet: { nodeCount: skynet.length },
    },
    summary: {
      matched: nodes.length,
      onlyInXdcStats: onlyInXdcStats.length,
      onlyInSkynet: onlyInSkynet.length,
      metrics: metricCounts,
    },
    nodes,
    onlyInXdcStats,
    onlyInSkynet,
    verdict: anyFail ? 'fail' : 'pass',
  };

  // 4. Report file + stdout
  const reportsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'reports');
  mkdirSync(reportsDir, { recursive: true });
  const reportPath = path.join(
    reportsDir,
    `parity-${report.generatedAt.replace(/[:.]/g, '-')}.json`
  );
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  log('report_written', { path: reportPath, verdict: report.verdict });

  if (opts.jsonOnly) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(renderTable(report) + '\n');
  }

  return anyFail ? 1 : 0;
}

const isMain =
  !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      log('fatal', { message: (err as Error).message });
      process.exit(2);
    });
}

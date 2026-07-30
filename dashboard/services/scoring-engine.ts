/**
 * Node Scoring Engine — AutoAgent Evaluator
 * Issue: https://github.com/XDCIndia/SkyNet/issues/66
 */
import { query } from '@/lib/db';
import { HOST_TELEMETRY_SQL } from '@/lib/node-metrics-stream';

const WEIGHTS = { sync: 0.35, peers: 0.25, uptime: 0.25, resources: 0.15 };

// Fragment shared by every query that feeds computeScore(): it pulls each
// node's latest skynet.node_metrics row (cpu/memory/disk) alongside the
// skynet.nodes row, aliased so it never collides with the same-named
// denormalized columns on skynet.nodes itself (#817). skynet.nodes.cpu_percent
// et al. are only kept fresh by the /api/v1/nodes/[id]/heartbeat path, not by
// the public /api/v1/nodes/heartbeat path (see migration 014's note on the two
// heartbeat "philosophies") — node_metrics is the one table every agent
// variant writes to, so it's the authoritative source. The nodes.* columns
// are kept as a fallback for the (rare) node with a row but no metrics yet.
//
// #886: node_metrics also holds the ethstats per-block chain-event stream,
// which never populates cpu_percent/memory_percent/disk_percent. Without the
// HOST_TELEMETRY_SQL filter, "the latest row for this node" could land on a
// chain-event row (all three NULL) even moments after a real host-telemetry
// row reported actual utilization — silently discarding a fresh, real
// reading in favor of "no data" and falling through to the (possibly stale)
// nodes.* fallback below. Filtering to rows that actually carry host
// telemetry fixes this structurally rather than relying on today's fleet
// topology (no node currently writes both streams — verified, but nothing
// enforces it; see lib/node-metrics-stream.ts).
const LATEST_METRICS_JOIN = `
  LEFT JOIN LATERAL (
    SELECT cpu_percent, memory_percent, disk_percent
    FROM skynet.node_metrics
    WHERE node_id = n.id
      AND ${HOST_TELEMETRY_SQL}
    ORDER BY collected_at DESC
    LIMIT 1
  ) lm ON true
`;
const LATEST_METRICS_SELECT = `
  lm.cpu_percent AS lm_cpu_percent,
  lm.memory_percent AS lm_memory_percent,
  lm.disk_percent AS lm_disk_percent
`;

export interface NodeScore {
  nodeId: string;
  syncScore: number;
  peerScore: number;
  uptimeScore: number;
  // null when the node has no CPU/memory/disk telemetry at all (neither a
  // node_metrics row nor the denormalized nodes.* fallback) — see
  // computeResourceScore() for why this must not collapse to 0.
  resourceScore: number | null;
  composite: number;
  grade: string;
}

function grade(score: number): string {
  if (score >= 0.9) return 'A';
  if (score >= 0.75) return 'B';
  if (score >= 0.5) return 'C';
  if (score >= 0.25) return 'D';
  return 'F';
}

// Converts a 0-100 utilization percentage into a 0-1 "headroom" score
// (100% used -> 0, 0% used -> 1). Clamps out-of-range readings (a glitching
// sensor reporting negative or >100) instead of letting them skew the
// average. Returns null for missing/non-numeric input so the caller can tell
// "no data" apart from "0% used".
function headroom(pct: unknown): number | null {
  const value = typeof pct === 'number' ? pct : pct != null ? Number(pct) : NaN;
  if (!Number.isFinite(value)) return null;
  const clamped = Math.min(100, Math.max(0, value));
  return 1 - clamped / 100;
}

// Resources: equal-weighted average of CPU/memory/disk headroom (#817).
// Equal weighting is deliberate — CPU/memory/disk pressure are different
// failure modes (transient saturation vs. slow-building exhaustion) and none
// of the three dominates node health enough to justify a non-obvious weight
// scheme for a number shown to end users. Any component with no data is
// dropped from the average rather than counted as 0% used (which would
// silently look like a perfectly healthy node) or 0 score (which would
// silently look like a failing one). If none of the three have data, the
// whole component is unavailable (null) rather than guessed.
function computeResourceScore(cpuPct: unknown, memPct: unknown, diskPct: unknown): number | null {
  const parts = [headroom(cpuPct), headroom(memPct), headroom(diskPct)].filter(
    (v): v is number => v !== null
  );
  if (parts.length === 0) return null;
  return parts.reduce((sum, v) => sum + v, 0) / parts.length;
}

function computeScore(nodeId: string, n: any, maxBlock: number): NodeScore {
  // Sync: 1.0 if at head, decreasing by gap
  const gap = Math.max(0, maxBlock - Number(n.block_height ?? 0));
  const syncScore = Math.max(0, 1 - gap / 1000);

  // Peers: 1.0 at 10+, linear below
  const peerScore = Math.min(1, (n.peer_count ?? 0) / 10);

  // Uptime: based on last_seen recency
  const lastSeen = n.last_seen ? Date.now() - new Date(n.last_seen).getTime() : Infinity;
  const uptimeScore = lastSeen < 300000 ? 1.0 : lastSeen < 600000 ? 0.5 : 0;

  // Resources: latest node_metrics row (falling back to the denormalized
  // nodes.* columns when there's no metrics row yet).
  const cpuPct = n.lm_cpu_percent ?? n.cpu_percent ?? null;
  const memPct = n.lm_memory_percent ?? n.memory_percent ?? null;
  const diskPct = n.lm_disk_percent ?? n.disk_percent ?? null;
  const resourceScore = computeResourceScore(cpuPct, memPct, diskPct);

  // When resourceScore is unavailable, exclude it from the composite instead
  // of treating missing data as a 0 (which would look like a failing node)
  // and renormalize the remaining weights so they still sum to 1.
  const composite =
    resourceScore === null
      ? (WEIGHTS.sync * syncScore + WEIGHTS.peers * peerScore + WEIGHTS.uptime * uptimeScore) /
        (WEIGHTS.sync + WEIGHTS.peers + WEIGHTS.uptime)
      : WEIGHTS.sync * syncScore +
        WEIGHTS.peers * peerScore +
        WEIGHTS.uptime * uptimeScore +
        WEIGHTS.resources * resourceScore;

  return { nodeId, syncScore, peerScore, uptimeScore, resourceScore, composite, grade: grade(composite) };
}

export async function scoreNode(nodeId: string): Promise<NodeScore> {
  const node = await query(
    `SELECT n.*, ${LATEST_METRICS_SELECT} FROM skynet.nodes n ${LATEST_METRICS_JOIN} WHERE n.id = $1`,
    [nodeId]
  );
  if (!node.rows?.[0]) throw new Error('Node not found');
  const n = node.rows[0];

  // Postgres returns bigint columns (and MAX of them) as strings; coerce to
  // Number explicitly so the gap is always numeric arithmetic, not string-y.
  const maxBlock = Number((await query(`SELECT MAX(block_height) as max FROM skynet.nodes WHERE network = $1`, [n.network])).rows[0]?.max ?? 0);

  return computeScore(nodeId, n, maxBlock);
}

export interface ValidatorScore extends NodeScore {
  address: string;
}

/**
 * Score on-chain validator (masternode) addresses by matching them to
 * registered nodes via skynet.nodes.coinbase. This aligns the scoring
 * engine's dataset with the explorer's on-chain masternode dataset.
 * Validators with no registered node are simply absent from the returned
 * map so callers can render an "untracked" state. When several nodes share
 * a coinbase, the one at the highest block height wins.
 */
export async function scoreValidators(addresses: string[], network = 'mainnet'): Promise<Map<string, ValidatorScore>> {
  const scores = new Map<string, ValidatorScore>();
  const normalized = [...new Set(addresses.map(a => a.toLowerCase()))];
  if (!normalized.length) return scores;

  const nodes = await query(
    `SELECT n.*, ${LATEST_METRICS_SELECT} FROM skynet.nodes n ${LATEST_METRICS_JOIN}
     WHERE network = $1 AND LOWER(coinbase) = ANY($2) ORDER BY block_height DESC NULLS LAST`,
    [network, normalized],
  );
  const maxBlock = Number((await query(
    `SELECT MAX(block_height) as max FROM skynet.nodes WHERE network = $1`,
    [network],
  )).rows[0]?.max ?? 0);

  for (const n of nodes.rows) {
    const address = String(n.coinbase ?? '').toLowerCase();
    if (!address || scores.has(address)) continue;
    scores.set(address, { address, ...computeScore(n.id, n, maxBlock) });
  }

  return scores;
}

export async function leaderboard(network = 'mainnet', limit = 20) {
  const nodes = await query(`SELECT id FROM skynet.nodes WHERE network = $1 AND last_seen > NOW() - INTERVAL '10 minutes' ORDER BY block_height DESC LIMIT $2`, [network, limit]);
  const scores = await Promise.all(nodes.rows.map((n: any) => scoreNode(n.id).catch(() => null)));
  return scores.filter(Boolean).sort((a: any, b: any) => b.composite - a.composite);
}

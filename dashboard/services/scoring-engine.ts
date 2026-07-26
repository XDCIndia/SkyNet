/**
 * Node Scoring Engine — AutoAgent Evaluator
 * Issue: https://github.com/XDCIndia/SkyNet/issues/66
 */
import { query } from '@/lib/db';

const WEIGHTS = { sync: 0.35, peers: 0.25, uptime: 0.25, resources: 0.15 };

export interface NodeScore {
  nodeId: string;
  syncScore: number;
  peerScore: number;
  uptimeScore: number;
  resourceScore: number;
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

function computeScore(nodeId: string, n: any, maxBlock: number): NodeScore {
  // Sync: 1.0 if at head, decreasing by gap
  const gap = Math.max(0, maxBlock - Number(n.block_height ?? 0));
  const syncScore = Math.max(0, 1 - gap / 1000);

  // Peers: 1.0 at 10+, linear below
  const peerScore = Math.min(1, (n.peer_count ?? 0) / 10);

  // Uptime: based on last_seen recency
  const lastSeen = n.last_seen ? Date.now() - new Date(n.last_seen).getTime() : Infinity;
  const uptimeScore = lastSeen < 300000 ? 1.0 : lastSeen < 600000 ? 0.5 : 0;

  // Resources: placeholder (needs agent data)
  const resourceScore = 0.7;

  const composite = WEIGHTS.sync * syncScore + WEIGHTS.peers * peerScore + WEIGHTS.uptime * uptimeScore + WEIGHTS.resources * resourceScore;

  return { nodeId, syncScore, peerScore, uptimeScore, resourceScore, composite, grade: grade(composite) };
}

export async function scoreNode(nodeId: string): Promise<NodeScore> {
  const node = await query(`SELECT * FROM skynet.nodes WHERE id = $1`, [nodeId]);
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
    `SELECT * FROM skynet.nodes WHERE network = $1 AND LOWER(coinbase) = ANY($2) ORDER BY block_height DESC NULLS LAST`,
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

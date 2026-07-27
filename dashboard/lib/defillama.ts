/**
 * Peer-chain fundamentals ingestion via DefiLlama (issue #678).
 *
 * Pulls chain-level TVL from the DefiLlama REST API (`/v2/chains`) and
 * reduces it to a comparable set of fundamentals for XDC and a configurable
 * peer set (rank within the set, share of peer TVL, ratio vs the median
 * peer). /api/cron/peer-fundamentals upserts one row per chain per day into
 * skynet.peer_chain_fundamentals (migration 195); the comparables are served
 * by /api/v1/analytics/peer-fundamentals.
 *
 * Configuration (see lib/env.ts):
 *   PEER_CHAINS - comma-separated DefiLlama chain names making up the
 *                 comparable set; must include XDC (default covers the
 *                 major EVM L1/L2 peers).
 */

import { env } from './env';

const DEFILLAMA_API_BASE = 'https://api.llama.fi';

/**
 * Default comparable set (DefiLlama `name` values, case-insensitive match).
 * XDC must stay in the set — it is the subject of the comparables.
 */
export const DEFAULT_PEER_CHAINS = [
  'XDC',
  'Ethereum',
  'Solana',
  'BNB Chain',
  'Polygon',
  'Avalanche',
  'Arbitrum',
  'Optimism',
  'Base',
] as const;

/** One chain entry from the DefiLlama /v2/chains payload. */
export interface ChainTvlRecord {
  /** DefiLlama chain name (e.g. "XDC", "BNB Chain"). */
  chain: string;
  /** Total value locked in USD. */
  tvl: number;
}

/** Comparable fundamentals for one peer chain at one point in time. */
export interface PeerChainFundamental {
  chain: string;
  tvl: number;
  /** 1-based rank by TVL (descending) within the comparable set. */
  rank: number;
  /** Fraction of the comparable set's combined TVL (0..1). */
  shareOfPeerTvl: number;
  /** TVL divided by the median TVL of the comparable set (1.0 = at median). */
  tvlVsMedian: number;
}

export interface DefiLlamaClientOptions {
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/** Normalize a chain name for case/whitespace-insensitive matching. */
export function normalizeChainName(name: string): string {
  return name.trim().toLowerCase();
}

/** Median of a non-empty numeric list; 0 for an empty list. */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

/**
 * Reduce the raw chain list to fundamentals for the requested peer set. Pure
 * — unit-tested without network access. Peer names missing from the payload
 * (renamed on DefiLlama, delisted, …) are skipped; each requested name maps
 * to at most one payload entry (first match wins).
 */
export function selectPeerFundamentals(
  chains: ChainTvlRecord[],
  peerNames: readonly string[]
): PeerChainFundamental[] {
  const byName = new Map<string, ChainTvlRecord>();
  for (const chain of chains) {
    const key = normalizeChainName(chain.chain);
    if (!byName.has(key)) {
      byName.set(key, chain);
    }
  }

  const peers: ChainTvlRecord[] = [];
  const seen = new Set<string>();
  for (const name of peerNames) {
    const key = normalizeChainName(name);
    if (seen.has(key)) continue;
    seen.add(key);
    const record = byName.get(key);
    if (record && Number.isFinite(record.tvl)) {
      peers.push(record);
    }
  }

  peers.sort((a, b) => b.tvl - a.tvl);
  const totalTvl = peers.reduce((sum, p) => sum + p.tvl, 0);
  const medianTvl = median(peers.map((p) => p.tvl));

  return peers.map((peer, index) => ({
    chain: peer.chain,
    tvl: peer.tvl,
    rank: index + 1,
    shareOfPeerTvl: totalTvl > 0 ? peer.tvl / totalTvl : 0,
    tvlVsMedian: medianTvl > 0 ? peer.tvl / medianTvl : 0,
  }));
}

/** Fetch the full chain-TVL list from DefiLlama. */
export async function fetchChainTvls(
  options: DefiLlamaClientOptions = {}
): Promise<ChainTvlRecord[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(`${DEFILLAMA_API_BASE}/v2/chains`, {
    headers: { Accept: 'application/json', 'User-Agent': 'skynet-peer-fundamentals' },
  });
  if (!res.ok) {
    throw new Error(`DefiLlama /v2/chains failed: ${res.status} ${res.statusText}`);
  }
  const raw = (await res.json()) as Array<{ name?: string; tvl?: number }>;
  if (!Array.isArray(raw)) {
    throw new Error('DefiLlama /v2/chains returned an unexpected payload');
  }
  return raw
    .filter((entry) => typeof entry?.name === 'string' && typeof entry?.tvl === 'number')
    .map((entry) => ({ chain: entry.name as string, tvl: entry.tvl as number }));
}

/**
 * Collect comparable fundamentals for the peer set: one DefiLlama call plus
 * the pure reduction above.
 */
export async function collectPeerChainFundamentals(
  peerNames: readonly string[],
  options: DefiLlamaClientOptions = {}
): Promise<PeerChainFundamental[]> {
  const chains = await fetchChainTvls(options);
  return selectPeerFundamentals(chains, peerNames);
}

/** Peer set from validated env, falling back to the default comparable set. */
export function getPeerChains(): string[] {
  const configured = env.PEER_CHAINS?.split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  return configured && configured.length > 0 ? configured : [...DEFAULT_PEER_CHAINS];
}

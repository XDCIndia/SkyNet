// Standby → Masternode promotion tracking (Issue #472)
//
// Pure helpers plus one thin RPC scan: rank validator candidates by staked
// votes, compute the top-108 cutoff, estimate blocks-to-promotion, and map
// last-sealing activity from recent blocks. RPC-facing helpers never throw —
// they return null so callers can degrade to a cached/partial payload instead
// of a 500 when XDC_RPC_URL is unavailable.

export const MASTERNODE_SET_SIZE = 108;
export const EPOCH_BLOCK_COUNT = 900;
export const AVG_BLOCK_TIME_SECONDS = 2;
// How many recent blocks to scan for last-sealed activity (single batched
// JSON-RPC call). ~1.1× the masternode set covers most active sealers.
export const SEALING_SCAN_DEPTH = 120;
const MAX_SEALING_SCAN_DEPTH = 900;

export type CandidateTier = 'active' | 'standby' | 'penalized';

export interface CandidateInput {
  address: string;    // 0x-prefixed, lowercased
  xdcAddress: string; // xdc-prefixed
  stakeXdc: number;   // staked votes in XDC
  tier: CandidateTier;
}

export interface SealingInfo {
  blockNumber: number;
  sealedAt: string; // ISO timestamp
}

export interface PromotionCandidate extends CandidateInput {
  rank: number;
  isInMasternodeSet: boolean;
  // XDC gap to the rank-108 cutoff for candidates below it; null when the
  // candidate is at/above the cutoff or no cutoff exists yet.
  votesToPromoteXdc: number | null;
  // XDC cushion above the cutoff for candidates at/above it; null otherwise.
  votesBufferAboveCutoffXdc: number | null;
  // Estimated blocks until promotion; null when promotion is stake-gated
  // (candidate does not currently have enough stake to enter the set).
  estBlocksToPromotion: number | null;
  lastSealedBlock: number | null;
  lastSealedAt: string | null;
}

export interface PromotionTracker {
  epoch: number;
  blockNumber: number;
  setSize: number;
  candidateCount: number;
  cutoffStakeXdc: number;
  cutoffAddress: string | null;
  blocksToNextEpoch: number;
  estNextEpochAt: string;
  candidates: PromotionCandidate[];
}

// Parse a formatted stake string ("1,234,567.89") to a number.
export function parseStakeXdc(stake?: string): number {
  if (!stake) return 0;
  const n = parseFloat(stake.replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

// Rank candidates by stake, descending. Ties break on address for
// determinism. Returns a new array; input is not mutated.
export function rankCandidates<T extends { address: string; stakeXdc: number }>(
  candidates: T[]
): (T & { rank: number })[] {
  return [...candidates]
    .sort((a, b) => {
      if (b.stakeXdc !== a.stakeXdc) return b.stakeXdc - a.stakeXdc;
      return a.address.localeCompare(b.address);
    })
    .map((c, i) => ({ ...c, rank: i + 1 }));
}

// Stake of the candidate sitting exactly at the cutoff rank. 0 when fewer
// candidates than the set size (no real cutoff yet).
export function computeCutoffStakeXdc(
  ranked: { rank: number; stakeXdc: number }[],
  setSize = MASTERNODE_SET_SIZE
): number {
  if (ranked.length < setSize) return 0;
  return ranked[setSize - 1]?.stakeXdc ?? 0;
}

// Blocks remaining in the current epoch. At an exact epoch boundary a full
// epoch remains (the boundary block starts the new epoch).
export function blocksToNextEpoch(
  blockNumber: number,
  epochBlockCount = EPOCH_BLOCK_COUNT
): number {
  const rem = blockNumber % epochBlockCount;
  return rem === 0 ? epochBlockCount : epochBlockCount - rem;
}

// Estimate blocks until a candidate is promoted into the masternode set:
// - active: already sealing → 0
// - standby/penalized with stake rank inside the set: promoted at the next
//   epoch switchover → blocks remaining in the current epoch
// - stake rank outside the set: promotion depends on acquiring more stake,
//   which cannot be predicted from chain reads → null
export function estimateBlocksToPromotion(opts: {
  rank: number;
  tier: CandidateTier;
  blockNumber: number;
  setSize?: number;
  epochBlockCount?: number;
}): number | null {
  const { rank, tier, blockNumber } = opts;
  const setSize = opts.setSize ?? MASTERNODE_SET_SIZE;
  if (tier === 'active') return 0;
  if (rank <= setSize) return blocksToNextEpoch(blockNumber, opts.epochBlockCount);
  return null;
}

// Build the full tracker payload from ranked candidates and an optional
// sealing map (address → SealingInfo, lowercased 0x addresses).
export function buildPromotionTracker(opts: {
  epoch: number;
  blockNumber: number;
  candidates: CandidateInput[];
  sealing?: Map<string, SealingInfo> | null;
  setSize?: number;
  epochBlockCount?: number;
  now?: Date;
}): PromotionTracker {
  const setSize = opts.setSize ?? MASTERNODE_SET_SIZE;
  const epochBlockCount = opts.epochBlockCount ?? EPOCH_BLOCK_COUNT;
  const now = opts.now ?? new Date();

  const ranked = rankCandidates(opts.candidates);
  const cutoffStakeXdc = computeCutoffStakeXdc(ranked, setSize);
  const remaining = blocksToNextEpoch(opts.blockNumber, epochBlockCount);

  const candidates: PromotionCandidate[] = ranked.map((c) => {
    const isInMasternodeSet = c.rank <= setSize;
    const gap = cutoffStakeXdc - c.stakeXdc;
    const sealing = opts.sealing?.get(c.address) ?? null;
    return {
      ...c,
      isInMasternodeSet,
      votesToPromoteXdc: cutoffStakeXdc > 0 && gap > 0 ? gap : null,
      votesBufferAboveCutoffXdc: cutoffStakeXdc > 0 && gap <= 0 ? Math.abs(gap) : null,
      estBlocksToPromotion: estimateBlocksToPromotion({
        rank: c.rank,
        tier: c.tier,
        blockNumber: opts.blockNumber,
        setSize,
        epochBlockCount,
      }),
      lastSealedBlock: sealing?.blockNumber ?? null,
      lastSealedAt: sealing?.sealedAt ?? null,
    };
  });

  return {
    epoch: opts.epoch,
    blockNumber: opts.blockNumber,
    setSize,
    candidateCount: ranked.length,
    cutoffStakeXdc,
    cutoffAddress: ranked.length >= setSize ? (ranked[setSize - 1]?.address ?? null) : null,
    blocksToNextEpoch: remaining,
    estNextEpochAt: new Date(
      now.getTime() + remaining * AVG_BLOCK_TIME_SECONDS * 1000
    ).toISOString(),
    candidates,
  };
}

// Scan the most recent blocks for sealing activity via a single batched
// JSON-RPC request. Returns a map of miner address (lowercase 0x) → sealing
// info, or null if the scan could not complete (RPC down, bad shape, …).
export async function fetchLastSealingActivity(
  rpcUrl: string,
  latestBlock: number,
  scanDepth = SEALING_SCAN_DEPTH,
  fetchImpl: typeof fetch = fetch
): Promise<Map<string, SealingInfo> | null> {
  try {
    const depth = Math.max(1, Math.min(scanDepth, MAX_SEALING_SCAN_DEPTH));
    const from = Math.max(0, latestBlock - depth + 1);

    const batch = [];
    for (let n = from; n <= latestBlock; n++) {
      batch.push({
        jsonrpc: '2.0',
        id: n,
        method: 'eth_getBlockByNumber',
        params: ['0x' + n.toString(16), false],
      });
    }

    const response = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(batch),
    });
    if (!response.ok) return null;

    const results = await response.json();
    if (!Array.isArray(results)) return null;

    const sealing = new Map<string, SealingInfo>();
    for (const entry of results) {
      const block = entry?.result;
      if (!block || block.error) continue;
      const miner = typeof block.miner === 'string' ? block.miner.toLowerCase() : null;
      const number = parseInt(block.number, 16);
      const timestamp = parseInt(block.timestamp, 16);
      if (!miner || !Number.isFinite(number) || !Number.isFinite(timestamp)) continue;
      // Batch responses may arrive unordered; keep the most recent per miner.
      const existing = sealing.get(miner);
      if (!existing || number > existing.blockNumber) {
        sealing.set(miner, {
          blockNumber: number,
          sealedAt: new Date(timestamp * 1000).toISOString(),
        });
      }
    }
    return sealing;
  } catch {
    return null;
  }
}

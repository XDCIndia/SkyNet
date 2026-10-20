/**
 * XDPoS consensus panel — pure helpers (#913 phase 2).
 *
 * The obvious panel — current validator, next validator, live quorum
 * progress — cannot be built from what SkyNet ingests: the ethstats
 * protocol carries no consensus fields, `skynet.node_metrics.qc_valid` /
 * `qc_signatures` / `vote_participation_percent` are NULL in every row
 * (verified: 0 non-null of 17.97M+ as of this change), and
 * `skynet.qc_metrics` is an empty table. This module builds exactly the four
 * honest substitutions the epic approved, each labelled as derived/assumed
 * rather than measured:
 *
 *   1. Latest block producer — a past fact (the `miner` of the latest
 *      observed block), never "current validator". Sourced elsewhere (see
 *      lib/stats-row.ts's `latestProducerByChain`); this module does not
 *      duplicate that.
 *   2. Next validator — omitted entirely. No function here computes one;
 *      there is nothing to reconcile because nothing is claimed.
 *   3. Quorum threshold — a labelled constant (registry_verified vs
 *      registry_unverified vs assumed_default — see ChainParamSource), with
 *      observed QC signatures always `unmeasured` (no writer anywhere in
 *      this system records them).
 *   4. Validator set — real only for chain 50 (the only chain
 *      `skynet.masternode_snapshots` reflects; see MASTERNODE_SNAPSHOT_CHAIN_ID),
 *      `unmeasured` everywhere else.
 *
 * No jsdom in this project (vitest runs in 'node') — everything with real
 * logic is a pure, directly-testable function, per the `stats-row.ts` /
 * `paginateNodes` / `deriveListDataState` precedent.
 */

import { measuredValue, unmeasured, type Measured } from './measured-contract';
import { getChainConfig, hasRegistryEntry, hasVerifiedConstants } from './chains';

// ---------------------------------------------------------------------------
// Epoch progress — derived from the registry epochLength and an observed
// block height. Pure arithmetic; no I/O.
// ---------------------------------------------------------------------------

/**
 * Three distinguishable states (#913 phase 2 adversarial pass finding: the
 * original two-state 'registry' | 'assumed_default' conflated "the numbers
 * are stored in lib/chains.ts" with "someone confirmed the numbers against
 * the chain", so e.g. chain 34093 rendered "Registry" — reading as
 * verified — for a value that was actually mainnet's copied in and never
 * checked):
 *
 *   - registry_verified   — a REGISTRY entry exists AND its constants are
 *     confirmed canonical for that specific chain (chains.ts's
 *     constantsVerified === true). Only chain 50 today.
 *   - registry_unverified — a REGISTRY entry exists, but its constants were
 *     inherited from mainnet defaults and never confirmed against this
 *     chain's own live state. 51, 5151, 34093 today.
 *   - assumed_default     — no REGISTRY entry at all; values come from
 *     fallbackConfig()'s guess. Unchanged from before this change.
 */
export type ChainParamSource = 'registry_verified' | 'registry_unverified' | 'assumed_default';

/** Which of the three sources produced a chain's epochLength/quorum/masternodeCount. */
export function chainParamSource(chainId: number): ChainParamSource {
  if (!hasRegistryEntry(chainId)) return 'assumed_default';
  return hasVerifiedConstants(chainId) ? 'registry_verified' : 'registry_unverified';
}

export interface EpochProgress {
  epoch: number;
  epochStartBlock: number;
  /** How many blocks into the epoch the observed height is (0-based). */
  blockInEpoch: number;
  epochLength: number;
  /** 0..1. */
  progressFraction: number;
  blocksRemaining: number;
}

/**
 * Epoch progress from a raw block height and the chain's epochLength.
 * `blockNumber`/`epochLength` must both be positive finite numbers — callers
 * with no observed height should not call this at all (there is nothing
 * to derive); see EpochPanelState below for the caller-facing Measured<> wrap.
 */
export function computeEpochProgress(params: {
  blockNumber: number;
  epochLength: number;
}): EpochProgress {
  const { blockNumber, epochLength } = params;
  const epoch = Math.floor(blockNumber / epochLength);
  const epochStartBlock = epoch * epochLength;
  const blockInEpoch = blockNumber - epochStartBlock;
  return {
    epoch,
    epochStartBlock,
    blockInEpoch,
    epochLength,
    progressFraction: blockInEpoch / epochLength,
    blocksRemaining: epochLength - blockInEpoch,
  };
}

// ---------------------------------------------------------------------------
// Cross-check against getCurrentEpoch() (lib/consensus-epoch.ts).
//
// Two functions share this name in this codebase:
//   - lib/consensus-epoch.ts's getCurrentEpoch() — reads
//     skynet.masternode_snapshots, a real, populated, but SINGLE-CHAIN table
//     (#811's collector polls exactly one Validator contract over one RPC —
//     see lib/masternode-snapshot-collector.ts, which defaults to no
//     network/rpcUrl override, resolving through getRpcUrl(undefined) to
//     chain 50/mainnet). Verified against production: latest snapshot epoch
//     117277 at block_number 105549903; floor(105549903/900) = 117277 —
//     the two arithmetics agree for chain 50.
//   - lib/consensus.ts's getCurrentEpoch(network) — makes a LIVE
//     eth_blockNumber RPC call via getRpcUrl(network). This is NOT used as
//     the cross-check reference here: for any chain without its own
//     rpcEnvKey (every chain except 50/51 — chainSpecificRpcUrl(20931) is
//     null, confirmed in lib/rpc.ts), getRpcUrl() silently falls back to
//     querying MAINNET and returns mainnet's height mislabeled as the
//     requested chain's — precisely the catastrophic-fallback bug
//     lib/rpc.ts's own chainSpecificRpcUrl() doc comment warns about (#826).
//     Cross-checking chain 20931 against it would silently compare 20931's
//     block height against mainnet's block height and misreport the result
//     as a same-chain disagreement.
//
// So: the DB-backed getCurrentEpoch() is the only cross-check source used,
// and only chain 50 has anything to cross-check against (masternode_snapshots
// carries no chain identifier and the collector only ever observes mainnet).
// ---------------------------------------------------------------------------

/** The only chain skynet.masternode_snapshots' collector observes (see doc comment above). */
export const MASTERNODE_SNAPSHOT_CHAIN_ID = 50;

export type EpochCrossCheckStatus = 'agree' | 'disagree' | 'not_applicable';

export interface EpochCrossCheck {
  status: EpochCrossCheckStatus;
  derivedEpoch: number;
  /** null whenever status is 'not_applicable'. */
  measuredEpoch: number | null;
  note: string;
}

/**
 * Reconcile the registry-derived epoch against lib/consensus-epoch.ts's
 * getCurrentEpoch() rather than picking one. Never silently prefers the
 * derived value — a disagreement is surfaced, not hidden.
 */
export function crossCheckEpoch(params: {
  chainId: number;
  derivedEpoch: number;
  measuredEpoch: number | null;
}): EpochCrossCheck {
  const { chainId, derivedEpoch, measuredEpoch } = params;

  if (chainId !== MASTERNODE_SNAPSHOT_CHAIN_ID) {
    return {
      status: 'not_applicable',
      derivedEpoch,
      measuredEpoch: null,
      note: `getCurrentEpoch() is sourced from skynet.masternode_snapshots, which only chain ${MASTERNODE_SNAPSHOT_CHAIN_ID}'s single-chain collector populates — there is no independent epoch source for chain ${chainId} to cross-check against.`,
    };
  }

  if (measuredEpoch === null) {
    return {
      status: 'not_applicable',
      derivedEpoch,
      measuredEpoch: null,
      note: 'skynet.masternode_snapshots has no rows yet (collector down, or a fresh install) — nothing to cross-check the derived epoch against.',
    };
  }

  if (derivedEpoch === measuredEpoch) {
    return {
      status: 'agree',
      derivedEpoch,
      measuredEpoch,
      note: 'Registry-derived epoch (block height ÷ epochLength) matches skynet.masternode_snapshots.',
    };
  }

  return {
    status: 'disagree',
    derivedEpoch,
    measuredEpoch,
    note: `Registry-derived epoch (${derivedEpoch}) disagrees with skynet.masternode_snapshots (${measuredEpoch}) — showing both rather than picking one.`,
  };
}

// ---------------------------------------------------------------------------
// Quorum — a labelled constant, never a measured value. Observed QC
// signatures are always unmeasured: no table in this system has ever
// recorded one (skynet.qc_metrics: 0 rows; node_metrics.qc_signatures/
// qc_valid/vote_participation_percent: 0 non-null of 17.97M+ rows, verified).
// ---------------------------------------------------------------------------

export const QC_UNMEASURED_REASON =
  'No writer records observed QC signatures anywhere in this system: skynet.qc_metrics has 0 rows and node metrics qc_signatures/qc_valid/vote_participation_percent are NULL in every row.';

export interface QuorumPanelInfo {
  chainId: number;
  epochLength: number;
  quorum: number;
  masternodeCount: number;
  /** Which of registry_verified/registry_unverified/assumed_default produced the three numbers above — see ChainParamSource. */
  source: ChainParamSource;
  /** Always unmeasured today — see QC_UNMEASURED_REASON. */
  observedQuorum: Measured<number>;
}

/** Source-labelled (registry_verified/registry_unverified/assumed_default) quorum/epoch constants for a chain, plus the (always unmeasured) observed QC signature count. */
export function quorumPanelInfo(chainId: number): QuorumPanelInfo {
  const cfg = getChainConfig(chainId);
  return {
    chainId,
    epochLength: cfg.epochLength,
    quorum: cfg.quorum,
    masternodeCount: cfg.masternodeCount,
    source: chainParamSource(chainId),
    observedQuorum: unmeasured<number>(QC_UNMEASURED_REASON),
  };
}

// ---------------------------------------------------------------------------
// Validator set — real only for MASTERNODE_SNAPSHOT_CHAIN_ID (mainnet); the
// masternode collector is single-chain and masternode_snapshots has no
// chain_id column, so any other chain's "validator set" cannot be
// distinguished from mainnet's in that table at all.
// ---------------------------------------------------------------------------

export interface ValidatorSetCounts {
  /** Set by the per-chain snapshot reader (#1192): the chain these counts were read for. */
  chainId?: number;
  active: number;
  standby: number;
  penalized: number;
  epoch: number;
  asOf: string;
  /** Seated (active) addresses, lowercased — chain_id-keyed readers only (#1192). */
  addresses?: string[];
  /** Standby addresses, lowercased — chain_id-keyed readers only (#1207). Empty = none recorded. */
  standbyAddresses?: string[];
}

export const VALIDATOR_SET_UNMEASURED_REASON =
  `skynet.masternode_snapshots has no chain_id rows for this chain: the Validator-contract collector is a single-chain collector (chain ${MASTERNODE_SNAPSHOT_CHAIN_ID}) and the per-chain XDPoS RPC collector (#1192) only covers chains flagged masternodeSnapshotRpc in lib/chains.ts that have a configured RPC.`;

/**
 * Resolve the honest validator-set value for `chainId` given the latest
 * masternode_snapshots counts (or null, e.g. collector down/fresh install).
 * `counts` should always be null for chainId !== MASTERNODE_SNAPSHOT_CHAIN_ID —
 * callers should not even query the table for other chains — but this
 * function does not trust that: it re-checks chainId itself so a caller
 * mistake can't leak mainnet's validator set onto another chain's panel.
 */
export function validatorSetForChain(
  chainId: number,
  counts: ValidatorSetCounts | null
): Measured<ValidatorSetCounts> {
  // #1192: other chains are measured only when the caller proves the counts were
  // read FOR that chain (chain_id-keyed snapshot rows); a bare counts object for
  // a non-mainnet chain is still refused so mainnet rows can never leak across.
  if (chainId !== MASTERNODE_SNAPSHOT_CHAIN_ID && counts?.chainId !== chainId) {
    return unmeasured<ValidatorSetCounts>(VALIDATOR_SET_UNMEASURED_REASON);
  }
  if (counts === null) {
    return unmeasured<ValidatorSetCounts>(
      'skynet.masternode_snapshots has no rows yet (collector down, or a fresh install).'
    );
  }
  return measuredValue(counts);
}

// ---------------------------------------------------------------------------
// #921 — live quorum. Chain 51 (Apothem) has a working RPC
// (chainSpecificRpcUrl(51) is non-null, unlike 5151/34093/every unregistered
// chain), so its true active-masternode count and quorum threshold are one
// XDPoS_getMasternodesByNumber("latest") call away — they do not need to
// stay a labelled registry constant the way epochLength does. Live-verified
// 2026-07-31: Apothem's real set is 25 active / 7 standby / 17 penalized
// (block 84,906,512+), not the registry's inherited masternodeCount: 108 —
// so the registry's 73-of-108 quorum this module previously surfaced for
// chain 51 via quorumPanelInfo() was actively wrong, not merely unconfirmed.
//
// This is deliberately a THIRD rendering path, distinct from both
// ChainParamSource states above: 'measured_live' data supersedes the
// registry/assumed quorum display entirely for chains with a configured RPC
// (today 50 and 51), while chains without one (5151, 34093, every
// unregistered chain) keep #920's registry_verified/registry_unverified/
// assumed_default labelling completely unchanged — see
// app/api/v1/stats/xdpos-panel/route.ts, which returns `liveQuorum: null`
// for those chains rather than attempting a fetch chainSpecificRpcUrl()
// would refuse anyway.
// ---------------------------------------------------------------------------

/**
 * The BFT quorum threshold for a live active-masternode count: floor(2n/3)+1.
 * XDPoS_getMasternodesByNumber does not expose a threshold/quorum field of
 * its own (confirmed against both mainnet and Apothem's live responses), so
 * this is a FORMULA applied to a measurement, not itself a measurement —
 * callers must label it as such (LIVE_QUORUM_BASIS_NOTE below), never present
 * it as read directly from the chain.
 *
 * Verified against both live reference points in this repo: n=108 (mainnet,
 * registry_verified) -> 73, matching lib/chains.ts's own mainnet constant;
 * n=25 (Apothem's real active set) -> 17, matching #921's own estimate.
 */
export function deriveQuorumThreshold(activeMasternodeCount: number): number {
  return Math.floor((2 * activeMasternodeCount) / 3) + 1;
}

/**
 * #1192: net2030's published quorum rule is ceil(2/3 x seated) (4 of 6), not
 * the mainnet floor(2n/3)+1 (5 of 6). Chains listed here use the ceil rule.
 */
export const CEIL_QUORUM_CHAIN_IDS: ReadonlySet<number> = new Set([2030]);

export function quorumThresholdForChain(chainId: number, seated: number): number {
  return CEIL_QUORUM_CHAIN_IDS.has(chainId) ? Math.ceil((2 * seated) / 3) : deriveQuorumThreshold(seated);
}

/**
 * Accept both response casings of XDPoS_getMasternodesByNumber: mainnet/Apothem
 * return {Number, Epoch, Masternodes, Standbynodes, Penalty}; net2030 returns
 * {number, masternodes} only. Untrusted input — unknown shapes pass through.
 */
export function normalizeMasternodesResult(raw: unknown): RawXdposMasternodesResult | null {
  if (raw == null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const pick = (a: string, b: string) => (r[a] !== undefined ? r[a] : r[b]);
  return {
    Number: pick('Number', 'number') as RawXdposMasternodesResult['Number'],
    Epoch: pick('Epoch', 'epoch') as RawXdposMasternodesResult['Epoch'],
    Masternodes: pick('Masternodes', 'masternodes'),
    Standbynodes: pick('Standbynodes', 'standbynodes'),
    Penalty: pick('Penalty', 'penalty'),
    Error: (pick('Error', 'error') as string | null | undefined) ?? null,
  };
}

/** Shown next to any live-measured quorum value so it never reads as chain-reported. */
export const LIVE_QUORUM_BASIS_NOTE =
  'Derived as ⌊2n/3⌋+1 from the live active masternode count (n) returned by XDPoS_getMasternodesByNumber — a formula applied to a measurement, not a value read directly from the chain (no RPC method here exposes a threshold field).';

export interface LiveQuorumInfo {
  chainId: number;
  /** Active masternode count — Masternodes.length from the live RPC response. */
  masternodeCount: number;
  standby: number;
  penalized: number;
  /**
   * The actual penalized addresses (lowercased), not only the tally above —
   * #941: "the panel shows counts; WHICH validators are penalized is
   * discarded today." Empty array when Penalty was absent/malformed rather
   * than the whole response being rejected — the count (`penalized`) already
   * degrades to 0 in that case via the same `Array.isArray` guard, so this
   * mirrors that, not a stricter rule.
   */
  penalizedAddresses: string[];
  /** deriveQuorumThreshold(masternodeCount) — see LIVE_QUORUM_BASIS_NOTE. */
  quorum: number;
  /** The block number the RPC response was snapshotted at. */
  blockNumber: number;
  /** The XDPoS epoch the RPC response reports, or null if the field was absent/non-numeric. */
  epoch: number | null;
  /** When this process fetched/derived the value (ISO 8601). */
  measuredAt: string;
}

/** Shape this module expects from a raw XDPoS_getMasternodesByNumber JSON-RPC `result`. Untrusted network input — every field is optional/unknown until validated. */
export interface RawXdposMasternodesResult {
  Number?: number | string;
  Epoch?: number;
  Masternodes?: unknown;
  Standbynodes?: unknown;
  Penalty?: unknown;
  Error?: string | null;
}

/**
 * Turn a raw (untrusted) XDPoS_getMasternodesByNumber RPC result into a
 * Measured<LiveQuorumInfo> — measured only when the response shape is
 * actually usable; any malformed/error shape degrades to `unmeasured` with a
 * reason naming the actual defect, never a silently-substituted registry
 * constant (#921's hard constraint: an RPC failure must never fall through
 * to lib/chains.ts's values).
 *
 * Pure and network-free by design — the route handler owns the actual fetch
 * (timeout, caching), this function only ever sees its already-resolved
 * result (or null/undefined on failure) so it is directly unit-testable.
 */
export function liveQuorumFromRpcResult(
  chainId: number,
  rawInput: RawXdposMasternodesResult | null | undefined
): Measured<LiveQuorumInfo> {
  const raw = normalizeMasternodesResult(rawInput);
  if (raw == null || typeof raw !== 'object') {
    return unmeasured<LiveQuorumInfo>(
      `Chain ${chainId}'s RPC returned no result for XDPoS_getMasternodesByNumber.`
    );
  }
  if (raw.Error) {
    return unmeasured<LiveQuorumInfo>(
      `Chain ${chainId}'s RPC reported an XDPoS error for XDPoS_getMasternodesByNumber: ${raw.Error}`
    );
  }
  if (!Array.isArray(raw.Masternodes)) {
    return unmeasured<LiveQuorumInfo>(
      `Chain ${chainId}'s XDPoS_getMasternodesByNumber response had no Masternodes array — malformed response, not treated as a fallback to the registry constant.`
    );
  }

  const blockNumberRaw = raw.Number;
  const blockNumber = typeof blockNumberRaw === 'string' ? parseInt(blockNumberRaw, 10) : blockNumberRaw;
  if (typeof blockNumber !== 'number' || !Number.isFinite(blockNumber)) {
    return unmeasured<LiveQuorumInfo>(
      `Chain ${chainId}'s XDPoS_getMasternodesByNumber response had a non-numeric Number field — malformed response.`
    );
  }

  const active = raw.Masternodes.length;
  if (active <= 0) {
    return unmeasured<LiveQuorumInfo>(
      `Chain ${chainId}'s XDPoS_getMasternodesByNumber response reported 0 active masternodes at block ${blockNumber} — treated as an implausible/malformed response rather than a real empty validator set.`
    );
  }

  const standby = Array.isArray(raw.Standbynodes) ? raw.Standbynodes.length : 0;
  const penalizedAddresses = Array.isArray(raw.Penalty)
    ? raw.Penalty.filter((a): a is string => typeof a === 'string' && a.trim() !== '').map((a) => a.toLowerCase())
    : [];
  const penalized = Array.isArray(raw.Penalty) ? raw.Penalty.length : 0;
  const epoch = typeof raw.Epoch === 'number' && Number.isFinite(raw.Epoch) ? raw.Epoch : null;

  return measuredValue<LiveQuorumInfo>({
    chainId,
    masternodeCount: active,
    standby,
    penalized,
    penalizedAddresses,
    quorum: quorumThresholdForChain(chainId, active),
    blockNumber,
    epoch,
    measuredAt: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------
// #935 — observed-producer quorum, the SECOND basis in the priority order
// this epic establishes:
//
//   1. Measured · live RPC — chains with a configured RPC endpoint
//      (chainSpecificRpcUrl(chainId) !== null, today 50/51). Shipped in #921/
//      #922 above; untouched by this section.
//   2. Observed producers (this section) — every OTHER chain that has
//      produced at least one block with a non-zero `miner` in
//      skynet.stats_blocks within the sample window.
//   3. Assumed default / registry constant (ChainParamSource above) — only
//      when a chain has produced nothing observable at all in the window.
//
// Chain 747 (no registry entry) previously fell all the way to tier 3 and
// rendered the mainnet-inherited "73 of 108", when its real, measurable set
// is 4 distinct producers -> quorum 3 of 4 (deriveQuorumThreshold(4) === 3).
//
// This is explicitly a LOWER BOUND on the registered validator set, never
// the set itself: a standby or penalised validator that produced no block
// inside the sample window will not appear as a distinct miner, so the
// count can only under-state the true size. Presenting it as anything more
// authoritative would repeat #920's exact defect ("Registry" read as
// "verified") one issue later — see OBSERVED_PRODUCER_BASIS_NOTE below,
// which every caller must surface alongside the number.
// ---------------------------------------------------------------------------

/** The all-zeros address ethstats reports as `miner` on non-sealed blocks —
 *  never a validator, and never countable as one. Shared by every module
 *  that reads a `miner`/`coinbase` field (this file, lib/stats-row.ts,
 *  lib/recent-blocks.ts) so the guard is written exactly once (#935: "the
 *  easiest thing to reintroduce"). */
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** Case-insensitive zero-address check. */
export function isZeroAddress(address: string | null | undefined): boolean {
  return !!address && address.toLowerCase() === ZERO_ADDRESS;
}

export interface ObservedProducer {
  /** Lowercased 0x address. */
  miner: string;
  /** Blocks this address produced inside the sample window. */
  blocks: number;
  /**
   * #946 — the highest block number this address produced inside the sample
   * window, with that block's own timestamp. Optional: only populated by
   * callers that pass `lastBlockNumber`/`lastBlockTs` per producer (today,
   * `lib/observed-chain-activity.ts`'s real fetch); test fixtures that only
   * care about the quorum-count tier may omit both, exactly as before this
   * change. This is what lets a producer's OWN observed cadence answer "has
   * this address produced recently" without a second query — see
   * `lib/observed-sealing.ts`.
   */
  lastBlockNumber?: number;
  lastBlockTs?: string;
}

export interface ObservedProducerSet {
  chainId: number;
  /** Distinct non-zero producers observed in the window, most-productive first. */
  producers: ObservedProducer[];
  /** deriveQuorumThreshold(producers.length) — see OBSERVED_PRODUCER_BASIS_NOTE. */
  quorum: number;
  /** Inclusive block-number bounds of the window actually scanned. */
  windowStartBlock: number;
  windowEndBlock: number;
}

/**
 * Shown next to any observed-producer quorum value. States both the
 * lower-bound caveat and the sample window so it is never mistaken for the
 * on-chain masternode list or a live RPC read (#935).
 */
export const OBSERVED_PRODUCER_BASIS_NOTE =
  'Counted from distinct non-zero block producers (miner) in skynet.stats_blocks over the stated block window — a LOWER BOUND on the registered validator set, since a standby or penalised validator that produced no block in the window will not appear. Not the on-chain masternode list, and not a live RPC read.';

/**
 * Turn per-miner block counts from the sample window into an observed
 * quorum, or `unmeasured` when nothing non-zero was observed at all (caller
 * then falls back to #920's registry_verified/registry_unverified/
 * assumed_default rendering — tier 3 of the priority order above).
 *
 * Re-filters null/blank/zero-address miners itself regardless of what the
 * SQL caller already excluded — defence in depth, the same posture as
 * `validatorSetForChain`'s chainId re-check above: this exclusion is named
 * in the epic as "the easiest thing to reintroduce", so it must hold even if
 * a future caller's WHERE clause regresses.
 */
export function deriveObservedProducerSet(params: {
  chainId: number;
  producerCounts: ReadonlyArray<{
    miner: string | null | undefined;
    blocks: number;
    /** #946 — see `ObservedProducer`'s own doc comment. Optional; omitted by
     *  callers/fixtures that only need the quorum-count tier. */
    lastBlockNumber?: number;
    lastBlockTs?: string;
  }>;
  windowStartBlock: number;
  windowEndBlock: number;
}): Measured<ObservedProducerSet> {
  const { chainId, producerCounts, windowStartBlock, windowEndBlock } = params;
  const real = producerCounts.filter(
    (p): p is { miner: string; blocks: number; lastBlockNumber?: number; lastBlockTs?: string } =>
      !!p.miner && !isZeroAddress(p.miner) && p.blocks > 0
  );

  if (real.length === 0) {
    return unmeasured<ObservedProducerSet>(
      `No non-zero block producer observed for chain ${chainId} in blocks ${windowStartBlock.toLocaleString('en-US')}–${windowEndBlock.toLocaleString('en-US')} — falling back to the registry/assumed quorum constant.`
    );
  }

  const producers = real
    .map((p) => ({
      miner: p.miner.toLowerCase(),
      blocks: p.blocks,
      ...(p.lastBlockNumber != null ? { lastBlockNumber: p.lastBlockNumber } : {}),
      ...(p.lastBlockTs != null ? { lastBlockTs: p.lastBlockTs } : {}),
    }))
    .sort((a, b) => b.blocks - a.blocks);

  return measuredValue<ObservedProducerSet>({
    chainId,
    producers,
    quorum: deriveQuorumThreshold(producers.length),
    windowStartBlock,
    windowEndBlock,
  });
}

// ---------------------------------------------------------------------------
// #942 part 2 — observed rotation order + deviations, for chains WITHOUT a
// configured RPC (747, 20931, 5151, 34093, …). Chains WITH one (50, 51)
// already have the authoritative source: #941's
// XDPoS_getMissedRoundsInEpochByBlockNum, consumed via missedRoundsFromRpcResult
// above — this section is NEVER used for those chains and must not be
// presented as equivalent to it (two tiers, labelled differently, per the
// epic).
//
// This is explicitly RETROSPECTIVE, not predictive: it establishes a
// candidate rotation cycle from the EARLIEST distinct producers observed in
// the sample window, then checks every LATER block already in that same
// window against the established cycle. It never computes or renders a
// "next validator" — #913 rejected `producers[round % n]` as a prediction
// that looks authoritative and is wrong whenever the real ordering or set
// differs from the observed one; showing who *has* deviated inside a window
// already observed is a fact about the past, not a guess about the future.
//
// Three caveats this data can never outgrow, all restated in
// OBSERVED_ROTATION_BASIS_NOTE below because a tooltip alone is not enough
// (#941's own no-mouse-required convention):
//   1. A rotation inferred from a sample is not the on-chain schedule.
//   2. A validator absent for the ENTIRE window is invisible, not "missing" —
//      it never appears in `cycle` at all, so it cannot be flagged.
//   3. The cycle LENGTH itself is an inference (the count of distinct
//      producers observed), not a chain-reported constant.
// ---------------------------------------------------------------------------

export interface RotationDeviation {
  /** The block number where the actual producer diverged from the established cycle. */
  number: number;
  /** Lowercased 0x address the established cycle predicted for this position. */
  expectedMiner: string;
  /** Lowercased 0x address that actually produced this block. */
  actualMiner: string;
}

export interface ObservedRotationInfo {
  chainId: number;
  /** Rotation order established from the EARLIEST cycleLength distinct
   *  producers observed, oldest-first, lowercased. */
  cycle: string[];
  /** cycle.length — an INFERENCE from the distinct producers observed, never a chain-reported constant. */
  cycleLength: number;
  /** Non-zero-address blocks actually considered in the window (oldest-to-newest order internally). */
  samplesConsidered: number;
  /** floor(samplesConsidered / cycleLength) — how many full cycles the window covers, including the establishing one. */
  fullCyclesObserved: number;
  /** Every later block (beyond the establishing cycle) whose producer did not match the established cycle's prediction for that position. Empty is a real measured zero — a clean, unbroken rotation — not the same as `unmeasured` below. */
  deviations: RotationDeviation[];
  windowStartBlock: number;
  windowEndBlock: number;
}

/** Shown alongside any observed-rotation value — states all three caveats above so it is never mistaken for the on-chain validator schedule or an RPC-sourced missed-rounds record (#941's tier 1). */
export const OBSERVED_ROTATION_BASIS_NOTE =
  'Inferred from consecutive block producers (miner) in skynet.stats_blocks over the stated window — NOT the on-chain validator schedule. A validator absent for the entire window is invisible, not "missing", and the cycle length itself is an inference (the count of distinct producers observed), not a chain-reported constant. Never used to predict the next validator.';

/**
 * Establish a candidate rotation cycle from consecutive block producers and
 * flag every later block that deviates from it (#942 part 2).
 *
 * `samples` may arrive in any order (the caller's SQL window is typically
 * `ORDER BY number DESC`); this function sorts oldest-first internally
 * before establishing the cycle, since a rotation only makes sense read
 * forward in time. Zero-address and null/blank miners are excluded exactly
 * like `deriveObservedProducerSet` (reusing `isZeroAddress`, same posture:
 * "the easiest thing to reintroduce", #935) — a gap-block's all-zeros miner
 * must never be treated as a rotation participant or a deviation.
 *
 * Requires at least 2 real samples to say anything at all; a single
 * observed block has no "next" to compare against. With fewer than
 * `2 * cycleLength` samples the cycle is still returned (candidate, from
 * whatever was observed) but `fullCyclesObserved` will read 0 or 1,
 * honestly reflecting that the window never confirmed the pattern repeats —
 * callers should surface `fullCyclesObserved` alongside the cycle rather
 * than implying full confidence from a bare "no deviations" empty array.
 */
export function deriveObservedRotation(params: {
  chainId: number;
  /** Any order — sorted oldest-first internally. */
  samples: ReadonlyArray<{ number: number; miner: string | null | undefined }>;
  windowStartBlock: number;
  windowEndBlock: number;
}): Measured<ObservedRotationInfo> {
  const { chainId, samples, windowStartBlock, windowEndBlock } = params;

  const real = samples
    .filter((s): s is { number: number; miner: string } => !!s.miner && !isZeroAddress(s.miner))
    .map((s) => ({ number: s.number, miner: s.miner.toLowerCase() }))
    .sort((a, b) => a.number - b.number);

  if (real.length < 2) {
    return unmeasured<ObservedRotationInfo>(
      `Fewer than 2 non-zero-address blocks observed for chain ${chainId} in blocks ${windowStartBlock.toLocaleString('en-US')}–${windowEndBlock.toLocaleString('en-US')} — not enough to infer a rotation.`
    );
  }

  const cycle: string[] = [];
  const seen = new Set<string>();
  for (const s of real) {
    if (!seen.has(s.miner)) {
      seen.add(s.miner);
      cycle.push(s.miner);
    }
  }
  const cycleLength = cycle.length;

  const deviations: RotationDeviation[] = [];
  for (let i = cycleLength; i < real.length; i++) {
    const expected = cycle[i % cycleLength]!;
    const actual = real[i]!.miner;
    if (actual !== expected) {
      deviations.push({ number: real[i]!.number, expectedMiner: expected, actualMiner: actual });
    }
  }

  return measuredValue<ObservedRotationInfo>({
    chainId,
    cycle,
    cycleLength,
    samplesConsidered: real.length,
    fullCyclesObserved: Math.floor(real.length / cycleLength),
    deviations,
    windowStartBlock,
    windowEndBlock,
  });
}

// ---------------------------------------------------------------------------
// #941 — XDPoS core consensus data: missed rounds per validator, the penalty
// list's actual addresses, measured epoch/period (superseding the registry
// constant when available), round alongside block number, a derived
// timeout rate, and commit status of the latest observed block.
//
// Every function below is a PURE parser of an already-resolved (untrusted)
// JSON-RPC `result` — the route handler owns the actual fetch (chain-specific
// RPC URL resolution, timeout, caching); see
// app/api/v1/stats/xdpos-panel/route.ts. This mirrors liveQuorumFromRpcResult
// above exactly, including its non-negotiable rule: a malformed/absent
// response degrades to `unmeasured` with a reason naming the actual defect,
// NEVER a silent fallback to a registry constant or a fabricated zero.
//
// Chains 747, 20931, 5151 and 34093 have no configured RPC
// (chainSpecificRpcUrl(chainId) === null) — every field this section adds is
// TIER 1 ONLY (#941's explicit constraint: "everything in this issue is tier
// 1 only"), so for those chains the route's fetch wrapper never even reaches
// these parsers; it short-circuits to `unmeasured` with the no-RPC reason
// before attempting any network I/O. There is no tier-2/tier-3 fallback for
// any of this section's data, unlike quorum's observed-producer tier above.
// ---------------------------------------------------------------------------

function parseNumericish(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// --- XDPoS_getMissedRoundsInEpochByBlockNum ---------------------------------

/** Shape this module expects from one entry of a raw MissedRounds array. Untrusted network input. */
export interface RawMissedRoundEntry {
  Round?: number | string;
  Miner?: string;
}

/** Shape this module expects from a raw XDPoS_getMissedRoundsInEpochByBlockNum JSON-RPC `result`. Untrusted network input. */
export interface RawMissedRoundsResult {
  EpochRound?: number | string;
  EpochBlockNumber?: number | string;
  MissedRounds?: unknown;
  Error?: string | null;
}

export interface MissedRoundEntry {
  round: number;
  /** Lowercased 0x address. */
  miner: string;
}

export interface ValidatorMissedCount {
  /** Lowercased 0x address. */
  miner: string;
  missed: number;
}

export interface MissedRoundsInfo {
  chainId: number;
  epochRound: number;
  epochBlockNumber: number;
  /** entries.length — a real, measured 0 is a distinct, legitimate value from `unmeasured` (#941's core requirement). */
  missedCount: number;
  missedRounds: MissedRoundEntry[];
  /** Aggregated per validator, most-missed first. */
  byValidator: ValidatorMissedCount[];
  measuredAt: string;
}

/**
 * Turn a raw (untrusted) XDPoS_getMissedRoundsInEpochByBlockNum RPC result
 * into a Measured<MissedRoundsInfo>.
 *
 * The critical distinction this function exists to preserve: zero missed
 * rounds from a live, well-formed response is a REAL, MEASURED zero
 * (`missedCount: 0`, `measured: true`) — never conflated with a genuinely
 * malformed response, which is `unmeasured`. Rendering the two the same way
 * ("0 missed rounds" for a chain that was never actually queryable) is the
 * exact defect class #941 exists to eliminate for this data.
 *
 * Live-verified against BOTH mainnet and Apothem (2026-08-01): the RPC
 * returns `MissedRounds: null` — NOT `[]` — when there is nothing to report
 * for the current epoch. `null` is therefore treated identically to an empty
 * array (a real measured zero), never as malformed; only a `MissedRounds`
 * field that is present and is neither `null` nor an array is rejected as
 * malformed.
 */
export function missedRoundsFromRpcResult(
  chainId: number,
  raw: RawMissedRoundsResult | null | undefined
): Measured<MissedRoundsInfo> {
  if (raw == null || typeof raw !== 'object') {
    return unmeasured<MissedRoundsInfo>(
      `Chain ${chainId}'s RPC returned no result for XDPoS_getMissedRoundsInEpochByBlockNum.`
    );
  }
  if (raw.Error) {
    return unmeasured<MissedRoundsInfo>(
      `Chain ${chainId}'s RPC reported an XDPoS error for XDPoS_getMissedRoundsInEpochByBlockNum: ${raw.Error}`
    );
  }

  const epochRound = parseNumericish(raw.EpochRound);
  const epochBlockNumber = parseNumericish(raw.EpochBlockNumber);
  if (epochRound == null || epochBlockNumber == null) {
    return unmeasured<MissedRoundsInfo>(
      `Chain ${chainId}'s XDPoS_getMissedRoundsInEpochByBlockNum response had a non-numeric EpochRound/EpochBlockNumber — malformed response.`
    );
  }

  // `MissedRounds: null` is the chain's own real-world shape for "nothing to
  // report this epoch" (see doc comment above) — a measured zero, not a
  // malformed response. Only a present-but-wrong-type MissedRounds (neither
  // null nor an array) is rejected below.
  const rawMissedRounds = raw.MissedRounds;
  let sourceArray: unknown[];
  if (rawMissedRounds == null) {
    sourceArray = [];
  } else if (Array.isArray(rawMissedRounds)) {
    sourceArray = rawMissedRounds;
  } else {
    return unmeasured<MissedRoundsInfo>(
      `Chain ${chainId}'s XDPoS_getMissedRoundsInEpochByBlockNum response had a non-array, non-null MissedRounds field — malformed response, not treated as a fallback to zero missed rounds.`
    );
  }

  const entries: MissedRoundEntry[] = [];
  for (const item of sourceArray) {
    if (!item || typeof item !== 'object') continue;
    const r = item as RawMissedRoundEntry;
    const round = parseNumericish(r.Round);
    const miner = typeof r.Miner === 'string' && r.Miner.trim() !== '' ? r.Miner.toLowerCase() : null;
    if (round == null || miner == null) continue;
    entries.push({ round, miner });
  }

  const byValidatorMap = new Map<string, number>();
  for (const e of entries) byValidatorMap.set(e.miner, (byValidatorMap.get(e.miner) ?? 0) + 1);
  const byValidator = Array.from(byValidatorMap.entries())
    .map(([miner, missed]) => ({ miner, missed }))
    .sort((a, b) => b.missed - a.missed);

  return measuredValue<MissedRoundsInfo>({
    chainId,
    epochRound,
    epochBlockNumber,
    missedCount: entries.length,
    missedRounds: entries,
    byValidator,
    measuredAt: new Date().toISOString(),
  });
}

// --- XDPoS_networkInformation — measured epochLength/period -----------------

/** Shape this module expects from a raw XDPoS_networkInformation JSON-RPC `result`. Untrusted network input. */
export interface RawNetworkInformationResult {
  NetworkId?: number;
  ConsensusConfigs?: { period?: unknown; epoch?: unknown; [key: string]: unknown } | null;
  Error?: string | null;
}

export interface NetworkConsensusConfig {
  chainId: number;
  networkId: number | null;
  /** ConsensusConfigs.epoch — the measured blocks-per-epoch. */
  epochLength: number;
  /** ConsensusConfigs.period — the measured block period, in seconds. */
  period: number;
  measuredAt: string;
}

/**
 * Turn a raw (untrusted) XDPoS_networkInformation RPC result into a
 * Measured<NetworkConsensusConfig>. This is what lets epochLength/period
 * become MEASURED rather than the registry_verified/registry_unverified/
 * assumed_default constant lib/chains.ts carries (#941, closing part of
 * #924) — see resolveEpochLength() below for how the two are reconciled
 * rather than one silently overriding the other.
 */
export function networkConsensusConfigFromRpcResult(
  chainId: number,
  raw: RawNetworkInformationResult | null | undefined
): Measured<NetworkConsensusConfig> {
  if (raw == null || typeof raw !== 'object') {
    return unmeasured<NetworkConsensusConfig>(
      `Chain ${chainId}'s RPC returned no result for XDPoS_networkInformation.`
    );
  }
  if (raw.Error) {
    return unmeasured<NetworkConsensusConfig>(
      `Chain ${chainId}'s RPC reported an XDPoS error for XDPoS_networkInformation: ${raw.Error}`
    );
  }
  const cfg = raw.ConsensusConfigs;
  if (!cfg || typeof cfg !== 'object') {
    return unmeasured<NetworkConsensusConfig>(
      `Chain ${chainId}'s XDPoS_networkInformation response had no ConsensusConfigs object — malformed response, not treated as a fallback to the registry constant.`
    );
  }
  const epochLength = parseNumericish(cfg.epoch);
  if (epochLength == null || epochLength <= 0) {
    return unmeasured<NetworkConsensusConfig>(
      `Chain ${chainId}'s XDPoS_networkInformation response had a non-numeric or non-positive ConsensusConfigs.epoch — malformed response.`
    );
  }
  const period = parseNumericish(cfg.period);
  if (period == null || period <= 0) {
    return unmeasured<NetworkConsensusConfig>(
      `Chain ${chainId}'s XDPoS_networkInformation response had a non-numeric or non-positive ConsensusConfigs.period — malformed response.`
    );
  }
  const networkId = typeof raw.NetworkId === 'number' && Number.isFinite(raw.NetworkId) ? raw.NetworkId : null;

  return measuredValue<NetworkConsensusConfig>({
    chainId,
    networkId,
    epochLength,
    period,
    measuredAt: new Date().toISOString(),
  });
}

export type EpochLengthSource = 'measured_live' | ChainParamSource;

export interface EpochLengthCrossCheck {
  status: 'agree' | 'disagree';
  measuredEpochLength: number;
  registryEpochLength: number;
  note: string;
}

/**
 * Reconcile a measured epochLength against lib/chains.ts's registry value —
 * the same "surface the disagreement, never silently prefer one" precedent
 * crossCheckEpoch() set above. Unlike crossCheckEpoch, there is no
 * not_applicable case here: fallbackConfig() always supplies a registry
 * epochLength to compare against, for every chain id.
 */
export function crossCheckEpochLength(params: {
  chainId: number;
  measuredEpochLength: number;
  registryEpochLength: number;
}): EpochLengthCrossCheck {
  const { chainId, measuredEpochLength, registryEpochLength } = params;
  if (measuredEpochLength === registryEpochLength) {
    return {
      status: 'agree',
      measuredEpochLength,
      registryEpochLength,
      note: `XDPoS_networkInformation's measured epochLength (${measuredEpochLength}) matches lib/chains.ts's registry value for chain ${chainId}.`,
    };
  }
  return {
    status: 'disagree',
    measuredEpochLength,
    registryEpochLength,
    note: `XDPoS_networkInformation measured epochLength ${measuredEpochLength} for chain ${chainId}, which disagrees with lib/chains.ts's registry value of ${registryEpochLength} — showing both rather than silently preferring one.`,
  };
}

export interface ResolvedEpochLength {
  epochLength: number;
  source: EpochLengthSource;
  /** The measured block period (seconds), or null when epochLength is not measured_live. */
  period: number | null;
  /** null only when epochLength is not measured_live (nothing measured to cross-check). */
  crossCheck: EpochLengthCrossCheck | null;
}

/**
 * The single place epoch-length consumers (epoch-progress arithmetic here,
 * and any future consumer) resolve which epochLength to use — measured_live
 * when a live XDPoS_networkInformation reading is available, the existing
 * registry/assumed constant otherwise. This is what keeps "a measured value
 * flows to every consumer consistently" true rather than leaving two sources
 * of truth (#941): callers must go through this function rather than reading
 * getChainConfig(chainId).epochLength directly once a measured value exists.
 */
export function resolveEpochLength(
  chainId: number,
  measuredConfig: Measured<NetworkConsensusConfig>
): ResolvedEpochLength {
  const registryEpochLength = getChainConfig(chainId).epochLength;
  if (!measuredConfig.measured) {
    return {
      epochLength: registryEpochLength,
      source: chainParamSource(chainId),
      period: null,
      crossCheck: null,
    };
  }
  const { epochLength: measuredEpochLength, period } = measuredConfig.value;
  return {
    epochLength: measuredEpochLength,
    source: 'measured_live',
    period,
    crossCheck: crossCheckEpochLength({ chainId, measuredEpochLength, registryEpochLength }),
  };
}

// --- XDPoS_getV2BlockByNumber — round, commit status, timeout rate ---------

/** Shape this module expects from a raw XDPoS_getV2BlockByNumber JSON-RPC `result`. Untrusted network input. */
export interface RawV2BlockResult {
  Number?: number | string;
  Round?: number | string;
  Committed?: unknown;
  Miner?: string;
  ParentHash?: string;
  Error?: string | null;
}

export interface V2BlockInfo {
  chainId: number;
  number: number;
  round: number;
  committed: boolean;
  /** Lowercased 0x address, or null when absent. */
  miner: string | null;
  parentHash: string | null;
  measuredAt: string;
}

/**
 * Live-verified against BOTH mainnet and Apothem (2026-08-01):
 * XDPoS_getV2BlockByNumber's `Miner` field arrives 32-byte LEFT-ZERO-PADDED
 * (64 hex chars — e.g. `0x000000000000000000000000051572ed...56ccc6`), unlike
 * every other address field this module reads (getMasternodesByNumber's
 * Masternodes/Standbynodes/Penalty, getMissedRoundsInEpochByBlockNum's
 * Miner), which are the standard 20-byte/40-hex-char form. Strips a leading
 * 24-hex-char (12-byte) zero pad down to the standard 40-hex-char address so
 * this field is comparable to every other validator address this module
 * handles (truncateValidatorAddress, matchValidatorToCoinbase) and to a
 * node's coinbase. Anything not matching either the padded or the standard
 * shape is passed through unchanged rather than guessed at.
 */
export function normalizePaddedAddress(addr: string): string {
  const stripped = addr.startsWith('0x') || addr.startsWith('0X') ? addr.slice(2) : addr;
  if (stripped.length === 64 && /^0{24}[0-9a-fA-F]{40}$/.test(stripped)) {
    return `0x${stripped.slice(24)}`;
  }
  return addr;
}

/**
 * Turn a raw (untrusted) XDPoS_getV2BlockByNumber RPC result into a
 * Measured<V2BlockInfo>. `Committed` must be a real boolean in the response —
 * a missing/non-boolean field is treated as malformed rather than assumed
 * true or false, since the whole point of surfacing this field is that it is
 * a real fact from the chain, not a guess.
 */
export function v2BlockFromRpcResult(
  chainId: number,
  raw: RawV2BlockResult | null | undefined
): Measured<V2BlockInfo> {
  if (raw == null || typeof raw !== 'object') {
    return unmeasured<V2BlockInfo>(`Chain ${chainId}'s RPC returned no result for XDPoS_getV2BlockByNumber.`);
  }
  if (raw.Error) {
    return unmeasured<V2BlockInfo>(
      `Chain ${chainId}'s RPC reported an XDPoS error for XDPoS_getV2BlockByNumber: ${raw.Error}`
    );
  }
  const number = parseNumericish(raw.Number);
  if (number == null) {
    return unmeasured<V2BlockInfo>(
      `Chain ${chainId}'s XDPoS_getV2BlockByNumber response had a non-numeric Number field — malformed response.`
    );
  }
  const round = parseNumericish(raw.Round);
  if (round == null) {
    return unmeasured<V2BlockInfo>(
      `Chain ${chainId}'s XDPoS_getV2BlockByNumber response had a non-numeric Round field — malformed response.`
    );
  }
  if (typeof raw.Committed !== 'boolean') {
    return unmeasured<V2BlockInfo>(
      `Chain ${chainId}'s XDPoS_getV2BlockByNumber response had no boolean Committed field — malformed response, not assumed committed or uncommitted.`
    );
  }
  const miner =
    typeof raw.Miner === 'string' && raw.Miner.trim() !== ''
      ? normalizePaddedAddress(raw.Miner.toLowerCase())
      : null;
  const parentHash = typeof raw.ParentHash === 'string' && raw.ParentHash.trim() !== '' ? raw.ParentHash : null;

  return measuredValue<V2BlockInfo>({
    chainId,
    number,
    round,
    committed: raw.Committed,
    miner,
    parentHash,
    measuredAt: new Date().toISOString(),
  });
}

/** A single {round, number} sample, timestamped — the unit deriveTimeoutRate() compares two of. */
export interface V2BlockSample {
  round: number;
  number: number;
  measuredAt: string;
}

export interface TimeoutRateInfo {
  chainId: number;
  roundsElapsed: number;
  blocksProduced: number;
  /** 0..1 — the fraction of elapsed rounds that did NOT produce a committed block. */
  timeoutRate: number;
  sincePrevMeasuredAt: string;
  measuredAt: string;
}

/**
 * Derive a timeout rate from two XDPoS_getV2BlockByNumber samples taken over
 * time (the route handler owns persisting the previous sample across
 * requests — see app/api/v1/stats/xdpos-panel/route.ts). Round and Number
 * diverge because XDPoS v2 began mid-chain (#941); the GAP between rounds
 * elapsed and blocks actually produced between two samples is the timeout
 * rate — a genuine consensus-health signal, not a guess.
 *
 * Every non-plausible input degrades to `unmeasured` naming the actual
 * anomaly rather than emitting a nonsensical (negative, >100%, etc.) rate:
 * a round that did not advance, a block number that decreased (reorg), or
 * more blocks produced than rounds elapsed (implausible under XDPoS's
 * one-block-per-successful-round rule).
 */
export function deriveTimeoutRate(
  chainId: number,
  prev: V2BlockSample,
  curr: V2BlockSample
): Measured<TimeoutRateInfo> {
  const roundsElapsed = curr.round - prev.round;
  if (roundsElapsed <= 0) {
    return unmeasured<TimeoutRateInfo>(
      `Chain ${chainId}'s round did not advance between the previous (${prev.round.toLocaleString('en-US')}) and current (${curr.round.toLocaleString('en-US')}) XDPoS_getV2BlockByNumber samples — nothing elapsed to derive a timeout rate from.`
    );
  }
  const blocksProduced = curr.number - prev.number;
  if (blocksProduced < 0) {
    return unmeasured<TimeoutRateInfo>(
      `Chain ${chainId}'s observed block number decreased between samples (${prev.number.toLocaleString('en-US')} → ${curr.number.toLocaleString('en-US')}) — treated as a reorg/anomaly, not used to derive a timeout rate.`
    );
  }
  if (blocksProduced > roundsElapsed) {
    return unmeasured<TimeoutRateInfo>(
      `Chain ${chainId} reported more blocks produced (${blocksProduced}) than rounds elapsed (${roundsElapsed}) between samples — an implausible pair, not used to derive a timeout rate.`
    );
  }

  return measuredValue<TimeoutRateInfo>({
    chainId,
    roundsElapsed,
    blocksProduced,
    timeoutRate: 1 - blocksProduced / roundsElapsed,
    sincePrevMeasuredAt: prev.measuredAt,
    measuredAt: curr.measuredAt,
  });
}

// ---------------------------------------------------------------------------
// #941 — validator-address presentation + monitored-node correlation.
// ---------------------------------------------------------------------------

/**
 * Middle-truncated address format, deliberately matching StatsNodeTable's
 * own local truncateAddress() (6 chars + … + 4 chars) EXACTLY, so a
 * validator address shown here reads as visually correlatable with the node
 * table's coinbase column (#941's convention). Duplicated rather than
 * imported: components/stats/StatsNodeTable.tsx is owned by a concurrent
 * change (#925 step 4) and must not be touched here.
 */
export function truncateValidatorAddress(addr: string): string {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

export interface CoinbaseMatch {
  matched: boolean;
  /** Monitored nodes sharing this coinbase — always 0 when matched is false. */
  nodeCount: number;
}

/**
 * Shown whenever a validator address (missed-round miner, or penalized
 * address) matches a monitored node's coinbase. A match is worth surfacing
 * as a link/correlation, but is NEVER proof the node in question IS that
 * validator — one coinbase can be shared by up to 15 nodes on some chains
 * (#935's own caveat, restated here for the same reason).
 */
export const COINBASE_MATCH_CAVEAT =
  'A coinbase match is not proof this address is the validator on that node — one coinbase can be shared by up to 15 nodes on some chains.';

/**
 * Whether `address` matches any monitored node's coinbase, using the same
 * lower-cased coinbase share counts lib/stats-row.ts's
 * coinbaseShareCountsByChain() already computes for the node table (passed in
 * by the caller — this module does not import lib/stats-row.ts to stay
 * dependency-free and avoid any coupling with the concurrent #925 change).
 */
export function matchValidatorToCoinbase(
  address: string,
  coinbaseCounts: Readonly<Record<string, number>> | null | undefined
): CoinbaseMatch {
  const count = coinbaseCounts?.[address.toLowerCase()] ?? 0;
  return count > 0 ? { matched: true, nodeCount: count } : { matched: false, nodeCount: 0 };
}

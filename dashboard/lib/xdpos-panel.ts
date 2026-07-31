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
  'No writer records observed QC signatures anywhere in this system: skynet.qc_metrics has 0 rows and skynet.node_metrics.qc_signatures/qc_valid/vote_participation_percent are NULL in every row.';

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
  active: number;
  standby: number;
  penalized: number;
  epoch: number;
  asOf: string;
}

export const VALIDATOR_SET_UNMEASURED_REASON =
  `skynet.masternode_snapshots is populated by a single-chain collector (polls one Validator contract over one RPC, defaulting to chain ${MASTERNODE_SNAPSHOT_CHAIN_ID}) and has no chain_id column — validator-set data for any other chain cannot be read from it.`;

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
  if (chainId !== MASTERNODE_SNAPSHOT_CHAIN_ID) {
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

/** Shown next to any live-measured quorum value so it never reads as chain-reported. */
export const LIVE_QUORUM_BASIS_NOTE =
  'Derived as ⌊2n/3⌋+1 from the live active masternode count (n) returned by XDPoS_getMasternodesByNumber — a formula applied to a measurement, not a value read directly from the chain (no RPC method here exposes a threshold field).';

export interface LiveQuorumInfo {
  chainId: number;
  /** Active masternode count — Masternodes.length from the live RPC response. */
  masternodeCount: number;
  standby: number;
  penalized: number;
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
  raw: RawXdposMasternodesResult | null | undefined
): Measured<LiveQuorumInfo> {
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
  const penalized = Array.isArray(raw.Penalty) ? raw.Penalty.length : 0;
  const epoch = typeof raw.Epoch === 'number' && Number.isFinite(raw.Epoch) ? raw.Epoch : null;

  return measuredValue<LiveQuorumInfo>({
    chainId,
    masternodeCount: active,
    standby,
    penalized,
    quorum: deriveQuorumThreshold(active),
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
  producerCounts: ReadonlyArray<{ miner: string | null | undefined; blocks: number }>;
  windowStartBlock: number;
  windowEndBlock: number;
}): Measured<ObservedProducerSet> {
  const { chainId, producerCounts, windowStartBlock, windowEndBlock } = params;
  const real = producerCounts.filter(
    (p): p is { miner: string; blocks: number } =>
      !!p.miner && !isZeroAddress(p.miner) && p.blocks > 0
  );

  if (real.length === 0) {
    return unmeasured<ObservedProducerSet>(
      `No non-zero block producer observed for chain ${chainId} in blocks ${windowStartBlock.toLocaleString('en-US')}–${windowEndBlock.toLocaleString('en-US')} — falling back to the registry/assumed quorum constant.`
    );
  }

  const producers = real
    .map((p) => ({ miner: p.miner.toLowerCase(), blocks: p.blocks }))
    .sort((a, b) => b.blocks - a.blocks);

  return measuredValue<ObservedProducerSet>({
    chainId,
    producers,
    quorum: deriveQuorumThreshold(producers.length),
    windowStartBlock,
    windowEndBlock,
  });
}

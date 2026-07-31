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

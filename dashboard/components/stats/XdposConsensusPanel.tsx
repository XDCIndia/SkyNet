'use client';

import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { truncateAddress } from '@/lib/ui-utils';
import {
  computeEpochProgress,
  crossCheckEpoch,
  quorumPanelInfo,
  resolveEpochLength,
  matchValidatorToCoinbase,
  truncateValidatorAddress,
  CEIL_QUORUM_CHAIN_IDS,
  COINBASE_MATCH_CAVEAT,
  LIVE_QUORUM_BASIS_NOTE,
  OBSERVED_PRODUCER_BASIS_NOTE,
  OBSERVED_ROTATION_BASIS_NOTE,
  QC_UNMEASURED_REASON,
  type ChainParamSource,
  type EpochCrossCheck,
  type LiveQuorumInfo,
  type ObservedProducerSet,
  type ObservedRotationInfo,
  type MissedRoundsInfo,
  type NetworkConsensusConfig,
  type V2BlockInfo,
  type TimeoutRateInfo,
} from '@/lib/xdpos-panel';
import { hasConfiguredRpcEnvKey } from '@/lib/chains';
import { unmeasured, type Measured } from '@/lib/measured-contract';
import type { ValidatorSetCounts, RotationDeviation } from '@/lib/xdpos-panel';
import type { SealingBasis, StaleProducer } from '@/lib/observed-sealing';
import { formatDurationHuman } from '@/lib/chain-tip-age';

export interface XdposConsensusPanelProps {
  chainId: number;
  chainLabel: string;
  /** The chain's own observed height (e.g. bestBlocks[chainId]) — null when unknown. */
  blockNumber: number | null;
  /** Latest observed block producer for this chain (WS `blocks` channel `miner`). */
  latestProducer: string | null | undefined;
  /**
   * Lower-cased coinbase -> monitored-node-count for THIS chain (#941), the
   * same map lib/stats-row.ts's coinbaseShareCountsByChain() computes for the
   * node table (StatsPageContent.tsx passes coinbasesByChain[chainId]).
   * Undefined is a normal state (no nodes loaded yet / this chain has none)
   * and simply means no validator address will show a monitored-node match —
   * never treated as an error.
   */
  coinbaseCounts?: Record<string, number>;
}

interface PanelApiData {
  validatorSet: Measured<ValidatorSetCounts>;
  measuredEpoch: number | null;
  /**
   * #921: null for chains with no configured RPC (5151, 34093, every
   * unregistered chain) — the client keeps #920's registry labelling for
   * those, unchanged. Non-null for chains with one (today 50, 51):
   * Measured<LiveQuorumInfo> — either the live masternode-count-derived
   * quorum, or `measured: false` naming why the RPC call didn't produce one
   * (never a silent fallback to the registry constant).
   */
  liveQuorum: Measured<LiveQuorumInfo> | null;
  /**
   * #935: null for chains 50/51 (they already have a `liveQuorum` answer —
   * tier 1 of the basis priority, so tier 2 never applies to them). Non-null
   * for every other chain: `Measured<ObservedProducerSet>` when at least one
   * non-zero-address block producer was observed in the sample window,
   * `unmeasured` when the chain has produced nothing observable at all — the
   * render falls back to #920's registry_verified/registry_unverified/
   * assumed_default rendering (tier 3) in that case, unchanged from before.
   */
  observedProducers: Measured<ObservedProducerSet> | null;
  /**
   * #942 part 2: same null-for-50/51 gating as `observedProducers` above
   * (computed from the SAME query — see lib/observed-chain-activity.ts).
   * Non-null for chains without a configured RPC: the rotation cycle
   * established from the earliest distinct producers observed in the
   * window, plus any later block that deviated from it. Labelled
   * "Observed" and never conflated with `missedRounds` below (the
   * authoritative source chains 50/51 use instead).
   */
  observedRotation: Measured<ObservedRotationInfo> | null;
  /**
   * #947 — whether `observedRotation`'s globally-inferred cycle/deviations
   * are even a fit for the FULL window (live-measured 2026-08-01: every
   * non-RPC chain with production showed MORE deviations than full cycles
   * observed). `null` exactly when `observedRotation` itself is `null`/
   * unmeasured — nothing to assess. When `reliable: false`, the component
   * MUST withdraw the cycle/deviations rendering entirely rather than cap
   * the list — see the render logic below.
   */
  rotationReliability: { reliable: boolean; reason: string } | null;
  /**
   * #947 — the signal withdrawing `observedRotation`'s deviations falls back
   * to: cycle members that have produced NOTHING within this chain's own
   * #946 sealing window — a real, defensible fact, reusing #946's window
   * arithmetic rather than a second invented threshold. `null` when
   * `sealingWindow` (below) is itself unmeasured or `observedRotation` is
   * `null`.
   */
  staleProducers: StaleProducer[] | null;
  /** #946's sealing-window basis for THIS chain — shown so "0 stale producers" is legible against the window it was checked over. `null` for RPC chains (50/51) and whenever `observedRotation` is `null`. */
  sealingWindow: Measured<SealingBasis> | null;
  /**
   * #941 — TIER 1 ONLY, unlike everything above: always `Measured<T>`, never
   * `null`, for EVERY chain id, including 747/20931/5151/34093. For chains
   * without a configured RPC these arrive `measured: false` with the no-RPC
   * reason already attached server-side — the component must never invent
   * its own "0"/blank rendering for them.
   */
  missedRounds: Measured<MissedRoundsInfo>;
  networkConsensusConfig: Measured<NetworkConsensusConfig>;
  v2Block: Measured<V2BlockInfo>;
  timeoutRate: Measured<TimeoutRateInfo>;
}

/** Dashed-outline, shape+text "Unmeasured" chip — never colour alone (#913). */
function UnmeasuredChip({ reason, label = 'Unmeasured' }: { reason: string; label?: string }) {
  return (
    <span
      title={reason}
      className="inline-flex items-center gap-1 rounded-xl border border-dashed border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--text-muted)]"
    >
      {label}
    </span>
  );
}

/**
 * Three visually distinct chips — shape (border style) AND text always
 * differ, never colour alone (#913). The distinction between "stored in the
 * registry" and "confirmed for this chain" must be visible on the panel
 * itself, not only in a hover tooltip: a tooltip is unreachable on touch and
 * undiscoverable without hovering, which is exactly how the original
 * two-state version of this tag let 34093 read as "verified" in review.
 */
function SourceTag({ source }: { source: ChainParamSource }) {
  if (source === 'registry_verified') {
    return (
      <span
        title="lib/chains.ts entry, confirmed canonical for this chain (constantsVerified: true)"
        className="inline-flex items-center rounded-full border border-solid border-[var(--border-card)] px-2 py-0.5 text-xs uppercase tracking-wide text-[var(--text-secondary)]"
      >
        Registry · verified
      </span>
    );
  }
  if (source === 'registry_unverified') {
    return (
      <span
        title="lib/chains.ts entry exists, but these constants were inherited from mainnet defaults and have not been confirmed against this chain's own live state"
        className="inline-flex items-center rounded-full border border-dashed border-[var(--border-subtle)] px-2 py-0.5 text-xs uppercase tracking-wide text-[var(--text-muted)]"
      >
        Registry · unconfirmed
      </span>
    );
  }
  return (
    <span
      title="No lib/chains.ts entry for this chain — using the mainnet-derived fallback default (900 / 73 / 108), not a value confirmed for this chain"
      className="inline-flex items-center rounded-full border border-dotted border-[var(--border-subtle)] px-2 py-0.5 text-xs uppercase tracking-wide text-[var(--text-muted)]"
    >
      Assumed default
    </span>
  );
}

/**
 * Live-measured tag (#921) — visually distinct (solid fill, not just a
 * border style) from all three SourceTag variants above, so a measured
 * value can never be mistaken for a labelled constant at a glance.
 */
function LiveMeasuredTag({ note }: { note?: string } = {}) {
  return (
    <span
      title={
        note ??
        "Fetched live from this chain's own configured RPC endpoint and cached briefly — not a lib/chains.ts constant."
      }
      className="inline-flex items-center rounded-full bg-[var(--accent-blue)]/10 border border-solid border-[var(--accent-blue)] px-2 py-0.5 text-xs uppercase tracking-wide text-[var(--accent-blue)]"
    >
      Measured · live RPC
    </span>
  );
}

/**
 * Observed-producer tag (#935) — tier 2 of the basis priority order.
 * Deliberately a DIFFERENT shape (rounded-xl, not rounded-full) from all four
 * tags above, on top of the always-different text: shape+text must differ,
 * never colour alone (#913), and this tier must never be visually
 * confusable with LiveMeasuredTag's "Measured · live RPC" — an observed
 * count is a lower bound derived from stored blocks, not a live chain read.
 */
function ObservedProducersTag() {
  return (
    <span
      title="Counted from distinct non-zero block producers (miner) in skynet.stats_blocks over the sample window — not a live RPC read."
      className="inline-flex items-center rounded-xl border border-solid border-[var(--accent-blue)] px-2 py-0.5 text-xs uppercase tracking-wide text-[var(--accent-blue)]"
    >
      Observed producers
    </span>
  );
}

/**
 * Observed-rotation tag (#942 part 2) — same shape family as
 * ObservedProducersTag (rounded-xl, solid border) since both are "derived
 * from stored blocks, not a live/authoritative source", but with its OWN
 * text so it is never confused with the quorum tile's tag or with #941's
 * authoritative "Measured · live RPC" missed-rounds tag.
 */
function ObservedRotationTag() {
  return (
    <span
      title={OBSERVED_ROTATION_BASIS_NOTE}
      className="inline-flex items-center rounded-xl border border-solid border-[var(--accent-blue)] px-2 py-0.5 text-xs uppercase tracking-wide text-[var(--accent-blue)]"
    >
      Observed rotation
    </span>
  );
}

function crossCheckNote(cc: EpochCrossCheck): string | null {
  if (cc.status === 'agree') return null; // silent when it agrees — nothing to flag
  return cc.note;
}

/**
 * #941 convention: reasons must be reachable WITHOUT a mouse — `<details>`,
 * never `title=` (a hover-only tooltip is unreachable on touch and by
 * keyboard, which is exactly how #913's original two-state SourceTag let
 * 34093 read as "verified" in review). Used for every new unmeasured-reason
 * and cross-check-disagreement note this change adds; the pre-existing
 * `title=` usage on UnmeasuredChip/SourceTag/LiveMeasuredTag above predates
 * this convention and is left as-is (out of scope for this change).
 */
function ReasonDetails({ summary, reason }: { summary: string; reason: string }) {
  return (
    <details className="mt-1">
      <summary className="cursor-pointer select-none text-xs text-[var(--text-muted)] underline decoration-dotted">
        {summary}
      </summary>
      <p className="mt-1 text-xs text-[var(--text-tertiary)]">{reason}</p>
    </details>
  );
}

/** An inline `<details>`-based note (e.g. the coinbase-match caveat) — same
 *  no-mouse-required rule as ReasonDetails, but styled to sit inline next to
 *  a validator address rather than stacked under a whole section. */
function InlineNote({ summary, detail }: { summary: string; detail: string }) {
  return (
    <details className="inline-block align-middle">
      <summary className="cursor-pointer select-none text-[var(--accent-blue)]">{summary}</summary>
      <span className="block text-[var(--text-tertiary)]">{detail}</span>
    </details>
  );
}

/** Dashed-outline "Unmeasured" chip (matches UnmeasuredChip's shape/text
 *  convention) with its reason in a keyboard-reachable `<details>` rather
 *  than `title=` — the #941 convention for every new field this change
 *  adds. */
function UnmeasuredBlock({ reason, label = 'Unmeasured' }: { reason: string; label?: string }) {
  return (
    <div>
      <span className="inline-flex items-center gap-1 rounded-xl border border-dashed border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--text-muted)]">
        {label}
      </span>
      <ReasonDetails summary="why?" reason={reason} />
    </div>
  );
}

/**
 * #949 — the "absence is a designed state" pattern for a fact absent for the
 * WHOLE scope of a chain: rather than N quarter-width grid cells each saying
 * "Unmeasured, no RPC" (36-42 chars of genuine content apiece — poor value,
 * per Fable's design doc), one line below the grid names every field this
 * applies to and the single shared cause. Rendered OUTSIDE the `.grid` div
 * (a panel footer, not a grid cell) so it never participates in the
 * row-stretch behaviour that motivated this fix in the first place. Reason
 * is reachable via `<details>`, matching every other reason on this panel —
 * never `title=`.
 */
function UnmeasurableSetFooter({ chainId, fields, reason }: { chainId: number; fields: string[]; reason: string }) {
  return (
    <div className="mt-3 pt-3 border-t border-[var(--border-subtle)]">
      <p className="text-xs text-[var(--text-tertiary)]">
        <span className="inline-flex items-center gap-1 rounded-xl border border-dashed border-[var(--border-subtle)] px-2 py-0.5 text-[var(--text-muted)] mr-1.5 align-middle">
          Not measurable on this chain
        </span>
        <span className="align-middle">{fields.join(' · ')}</span>
      </p>
      <ReasonDetails summary="why" reason={`Chain ${chainId}: ${reason}`} />
    </div>
  );
}

/** Placeholder reason for a #941 tier-1 field before the fetch has resolved
 *  at all — distinct from any server-supplied reason, and never rendered as
 *  a 0/blank; the component's loading branch takes priority over this while
 *  `loading` is true, so a user only ever sees this text if the response
 *  itself omitted the field (defensive parsing, not the expected path). */
const NOT_YET_LOADED_REASON = 'This request has not completed yet.';

function unmeasuredFallback<T>(value: Measured<T> | undefined): Measured<T> {
  return value ?? unmeasured<T>(NOT_YET_LOADED_REASON);
}

/**
 * The unmeasured reason for a possibly-absent Measured<T>, or `fallback` when
 * it is measured/absent — a small typed helper so JSX doesn't need to
 * re-narrow a Measured<T> union through an optional chain (TS does not carry
 * discriminated-union narrowing through `data?.field.measured` the way it
 * does for a plain `x.measured` check on a non-optional local).
 */
function unmeasuredReasonOf<T>(m: Measured<T> | undefined, fallback: string): string {
  if (!m) return fallback;
  return m.measured ? fallback : m.reason;
}

// ---------------------------------------------------------------------------
// #947 — Validator rotation tile fix. Two defects: an unbounded per-item
// list (128,361 px measured live on chain 747; #936 already cut Recent
// Blocks the same way) and the underlying model not fitting the full
// window (3,374 deviations against 1,236 cycles — more deviations than
// cycles observed). `DeviationList` addresses the FIRST defect (capped,
// collapsed behind `<details>`) as defense in depth even though
// `rotationReliability` should route almost every real chain away from
// this branch entirely. `RotationUnreliableFallback` addresses the SECOND:
// it withdraws the cycle/deviations rendering and substitutes the one
// signal #947 calls unambiguous — reusing #946's own sealing-window
// arithmetic, not a second invented threshold.
// ---------------------------------------------------------------------------

/** Same cap-and-collapse treatment #936 applied to Recent Blocks — shown
 *  even in the (rare/defensive) `reliable: true` branch. */
const ROTATION_LIST_CAP = 20;

function DeviationList({
  deviations,
  coinbaseCounts,
}: {
  deviations: RotationDeviation[];
  coinbaseCounts?: Record<string, number>;
}) {
  const shown = deviations.slice(0, ROTATION_LIST_CAP);
  const rest = deviations.slice(ROTATION_LIST_CAP);
  const renderRow = (d: RotationDeviation) => {
    const match = matchValidatorToCoinbase(d.actualMiner, coinbaseCounts);
    return (
      <li key={`${d.number}-${d.actualMiner}`} className="font-mono text-xs text-[var(--text-primary)] flex items-center gap-1 flex-wrap">
        block {d.number.toLocaleString()}: expected {truncateValidatorAddress(d.expectedMiner)}, got{' '}
        {truncateValidatorAddress(d.actualMiner)}
        {match.matched && (
          <InlineNote
            summary={`↔ ${match.nodeCount} monitored node${match.nodeCount === 1 ? '' : 's'}`}
            detail={COINBASE_MATCH_CAVEAT}
          />
        )}
      </li>
    );
  };
  return (
    <>
      <ul className="mt-1 space-y-0.5">{shown.map(renderRow)}</ul>
      {rest.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer select-none text-xs text-[var(--text-muted)] underline decoration-dotted">
            + {rest.length.toLocaleString()} more
          </summary>
          <ul className="mt-1 space-y-0.5">{rest.map(renderRow)}</ul>
        </details>
      )}
    </>
  );
}

function StaleProducerList({
  staleProducers,
  coinbaseCounts,
}: {
  staleProducers: StaleProducer[];
  coinbaseCounts?: Record<string, number>;
}) {
  const shown = staleProducers.slice(0, ROTATION_LIST_CAP);
  const rest = staleProducers.slice(ROTATION_LIST_CAP);
  const renderRow = (p: StaleProducer) => {
    const match = matchValidatorToCoinbase(p.miner, coinbaseCounts);
    return (
      <li key={p.miner} className="font-mono text-xs text-[var(--text-primary)] flex items-center gap-1 flex-wrap">
        {truncateValidatorAddress(p.miner)}: last produced block {p.lastBlockNumber.toLocaleString()},{' '}
        {formatDurationHuman(p.ageSeconds * 1000)} ago
        {match.matched && (
          <InlineNote
            summary={`↔ ${match.nodeCount} monitored node${match.nodeCount === 1 ? '' : 's'}`}
            detail={COINBASE_MATCH_CAVEAT}
          />
        )}
      </li>
    );
  };
  return (
    <>
      <ul className="mt-1 space-y-0.5">{shown.map(renderRow)}</ul>
      {rest.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer select-none text-xs text-[var(--text-muted)] underline decoration-dotted">
            + {rest.length.toLocaleString()} more
          </summary>
          <ul className="mt-1 space-y-0.5">{rest.map(renderRow)}</ul>
        </details>
      )}
    </>
  );
}

/**
 * The withdrawal message + fallback signal for a chain whose
 * globally-inferred rotation does not fit the full window
 * (`rotationReliability.reliable === false`). Never renders the
 * cycle/deviations at all in this branch — showing nothing beats showing a
 * number this large as fact (#947's own framing).
 *
 * #949: #947's message is correct but was rendered expanded by default,
 * dragging this tile (and its three row-2 siblings, via CSS grid stretch) to
 * 436px on a 629-char reason. The verdict + measured numbers now render as a
 * one-line summary (always visible, no click needed — the numbers are the
 * whole point of #947 and must not require an interaction to see); the full
 * prose sentence and the per-producer staleness breakdown move behind a
 * `<details>` (keyboard/touch reachable, never `title=`, per the #941
 * convention already used elsewhere on this panel). Nothing here is deleted,
 * only reordered: same reason string, same numbers, same stale-producer list,
 * same "why this replaced the rotation sequence" note.
 */
function RotationUnreliableFallback({
  reliability,
  staleProducers,
  sealingWindow,
  coinbaseCounts,
}: {
  reliability: { reliable: boolean; reason: string };
  staleProducers: StaleProducer[] | null;
  sealingWindow: Measured<SealingBasis> | null;
  coinbaseCounts?: Record<string, number>;
}) {
  // The measured fact ("N deviations against M full cycles observed") is the
  // clause before the em-dash; the rest is the prose explaining what that
  // means. Splitting it lets the numbers stay visible in the collapsed
  // summary without requiring a click, while the explanatory prose (which
  // repeats the same numbers in sentence form) moves inside <details>.
  const [measuredFact] = reliability.reason.split(' — ');
  return (
    <div>
      <p className="text-sm text-[var(--text-primary)]">Rotation: not reliably determinable</p>
      <details className="mt-1">
        <summary className="cursor-pointer select-none text-xs text-[var(--text-muted)] underline decoration-dotted">
          {measuredFact}
        </summary>
        <div className="mt-1">
          <p className="text-xs text-[var(--text-tertiary)]">
            This chain's rotation order is not reliably determinable across the observed window: {reliability.reason}
          </p>
          {!sealingWindow || !sealingWindow.measured || !staleProducers ? (
            <ReasonDetails
              summary="why there is no fallback signal either"
              reason={
                !sealingWindow
                  ? 'No sealing-window basis (measured block period × observed validator-set size) is available for this chain yet.'
                  : !sealingWindow.measured
                    ? sealingWindow.reason
                    : 'No per-producer recency data is available for this chain yet.'
              }
            />
          ) : staleProducers.length === 0 ? (
            <p className="mt-1 text-xs text-[var(--text-tertiary)]">
              0 of this chain's known validator addresses have gone quiet beyond the expected{' '}
              {formatDurationHuman(sealingWindow.value.windowSeconds * 1000)} sealing window — a real measured zero,
              not the same as no data.
            </p>
          ) : (
            <>
              <p className="mt-1 text-xs text-[var(--text-tertiary)]">
                {staleProducers.length} known validator address{staleProducers.length === 1 ? '' : 'es'} produced
                nothing within the expected {formatDurationHuman(sealingWindow.value.windowSeconds * 1000)} sealing
                window:
              </p>
              <StaleProducerList staleProducers={staleProducers} coinbaseCounts={coinbaseCounts} />
            </>
          )}
        </div>
      </details>
      <ReasonDetails summary="why this replaced the rotation sequence" reason={OBSERVED_ROTATION_BASIS_NOTE} />
    </div>
  );
}

/**
 * XDPoS consensus panel (#913 phase 2) — the honest substitute for a
 * "current validator / next validator / live quorum" panel that cannot be
 * built from what SkyNet ingests (no consensus fields over ethstats, no
 * per-chain XDPoS RPC, QC signatures never written anywhere). Originally
 * exactly four elements, each labelled as derived/assumed rather than
 * measured; #941 adds three more (penalized validators, missed rounds, round
 * + commit status/timeout rate) plus a measured epochLength/period, all
 * TIER 1 ONLY (see PanelApiData's doc comment above):
 *
 *   1. Latest block producer — a past fact, not a claim about who is
 *      validating now.
 *   2. (Next validator is intentionally absent — see the epic: inferring it
 *      from round-robin order would look authoritative and be wrong.)
 *   3. Quorum threshold — a constant labelled registry_verified /
 *      registry_unverified / assumed_default (see lib/xdpos-panel.ts's
 *      ChainParamSource); observed QC signatures always render Unmeasured.
 *   4. Validator set — real on mainnet, Unmeasured everywhere else.
 *   5. Penalized validators (#941) — the actual addresses, TIER 1 ONLY.
 *   6. Missed rounds this epoch (#941) — TIER 1 ONLY; an empty array is a
 *      real measured zero, distinct from Unmeasured.
 *   7. Round + commit status + derived timeout rate (#941) — TIER 1 ONLY.
 *
 *   #949: 5-7 are TIER 1 ONLY with no observed/registry fallback, so on a
 *   chain with no configured RPC they are ALWAYS unmeasured, structurally —
 *   never rendered as three individual tiles there. Instead a single
 *   `UnmeasurableSetFooter` line below the grid names all three and the one
 *   shared cause (see the render logic and #949's own comment there). The
 *   rotation tile (8) also had its verbose #947 reasoning collapsed behind
 *   `<details>` by the same change — see `RotationUnreliableFallback` above.
 */
export default function XdposConsensusPanel({
  chainId,
  chainLabel,
  blockNumber,
  latestProducer,
  coinbaseCounts,
}: XdposConsensusPanelProps) {
  const [data, setData] = useState<PanelApiData | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFetchError(null);
    fetch(`/api/v1/stats/xdpos-panel?chainId=${chainId}`)
      .then((res) => res.json())
      .then((json) => {
        if (cancelled) return;
        if (!json.success) throw new Error(json.error || 'request failed');
        setData({
          validatorSet: json.data.validatorSet,
          measuredEpoch: json.data.measuredEpoch,
          liveQuorum: json.data.liveQuorum ?? null,
          observedProducers: json.data.observedProducers ?? null,
          observedRotation: json.data.observedRotation ?? null,
          rotationReliability: json.data.rotationReliability ?? null,
          staleProducers: json.data.staleProducers ?? null,
          sealingWindow: json.data.sealingWindow ?? null,
          missedRounds: unmeasuredFallback<MissedRoundsInfo>(json.data.missedRounds),
          networkConsensusConfig: unmeasuredFallback<NetworkConsensusConfig>(json.data.networkConsensusConfig),
          v2Block: unmeasuredFallback<V2BlockInfo>(json.data.v2Block),
          timeoutRate: unmeasuredFallback<TimeoutRateInfo>(json.data.timeoutRate),
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setFetchError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [chainId]);

  const quorum = quorumPanelInfo(chainId);
  // #921: static, network-free — known before the fetch resolves, so the
  // registry-based rendering for chains without an RPC never waits on it.
  const expectsLiveQuorum = hasConfiguredRpcEnvKey(chainId);
  const liveQuorum = data?.liveQuorum ?? null;
  // #941 — resolveEpochLength() is the single place epoch-length consumers
  // go through: measured_live (from XDPoS_networkInformation) when available,
  // falling back to the unchanged registry_verified/registry_unverified/
  // assumed_default constant otherwise. Before the fetch resolves this is
  // fed an unmeasured placeholder, which resolves to exactly today's
  // registry-based behaviour until the live value (if any) arrives.
  const networkConsensusConfig =
    data?.networkConsensusConfig ?? unmeasured<NetworkConsensusConfig>(NOT_YET_LOADED_REASON);
  const resolvedEpochLength = resolveEpochLength(chainId, networkConsensusConfig);
  const epoch =
    blockNumber != null ? computeEpochProgress({ blockNumber, epochLength: resolvedEpochLength.epochLength }) : null;
  const cc =
    epoch != null
      ? crossCheckEpoch({ chainId, derivedEpoch: epoch.epoch, measuredEpoch: data?.measuredEpoch ?? null })
      : null;

  return (
    <section aria-label="XDPoS consensus" className="card-xdc">
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-[var(--accent-blue)]" aria-hidden="true" />
          <h2 className="text-base font-medium text-[var(--text-primary)]">XDPoS consensus</h2>
        </div>
        <span className="text-xs text-[var(--text-secondary)]">{chainLabel}</span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* 1. Latest block producer — a past fact, never "current validator". */}
        <div>
          <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
            Latest block producer
          </h3>
          {latestProducer ? (
            <p
              title={`Producer of the miner field on the most recently observed block for this chain. Not a claim about who is validating right now — XDPoS block production rotates by epoch/round.`}
              className="font-mono text-sm text-[var(--text-primary)]"
            >
              {truncateAddress(latestProducer)}
            </p>
          ) : (
            <UnmeasuredChip reason="No block has been observed yet on the WS blocks channel for this chain this session." />
          )}
        </div>

        {/* 2. Next validator intentionally omitted — no section here. */}

        {/* 3a. Epoch progress — derived from measured epochLength (#941, when
            this chain has a configured RPC) or the existing registry/assumed
            constant otherwise; see resolveEpochLength() above. */}
        <div>
          <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
            Epoch progress
          </h3>
          {epoch != null ? (
            <>
              <p className="text-sm text-[var(--text-primary)]">
                Epoch {epoch.epoch.toLocaleString()}
                <span className="text-[var(--text-tertiary)]">
                  {' '}
                  · block {epoch.blockInEpoch.toLocaleString()}/{epoch.epochLength.toLocaleString()}
                </span>
              </p>
              <div
                role="img"
                aria-label={`${Math.round(epoch.progressFraction * 100)}% through the epoch`}
                className="mt-1.5 h-1.5 w-full rounded-full bg-[var(--bg-input)] overflow-hidden"
              >
                <div
                  className="h-full bg-[var(--accent-blue)]"
                  style={{ width: `${Math.min(100, Math.max(0, epoch.progressFraction * 100))}%` }}
                />
              </div>
              <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                {resolvedEpochLength.source === 'measured_live' ? (
                  <LiveMeasuredTag note="Fetched live from this chain's own RPC (XDPoS_networkInformation) and cached briefly — not a lib/chains.ts constant." />
                ) : (
                  <SourceTag source={resolvedEpochLength.source} />
                )}
                {resolvedEpochLength.period != null && (
                  <span className="text-xs text-[var(--text-tertiary)]">period {resolvedEpochLength.period}s</span>
                )}
                {cc && cc.status !== 'agree' && (
                  <span
                    title={crossCheckNote(cc) ?? undefined}
                    className="text-xs text-[var(--text-muted)]"
                  >
                    {cc.status === 'disagree' ? '⚠ cross-check disagrees' : 'no cross-check available'}
                  </span>
                )}
              </div>
              {/* #941 — measured epochLength vs the registry constant: surface
                  a disagreement rather than silently preferring either (the
                  crossCheckEpoch precedent above). */}
              {resolvedEpochLength.crossCheck && resolvedEpochLength.crossCheck.status === 'disagree' && (
                <InlineNote
                  summary="⚠ measured epochLength disagrees with the registry"
                  detail={resolvedEpochLength.crossCheck.note}
                />
              )}
            </>
          ) : (
            <UnmeasuredChip reason="No observed block height for this chain yet." />
          )}
        </div>

        {/* 3b. Quorum threshold. Basis priority (#935):
            1. Measured · live RPC (#921/#922) — chains with a configured RPC
               (today 50, 51): data.liveQuorum non-null, unchanged below.
            2. Observed producers (#935) — every OTHER chain, when at least
               one non-zero-address block producer was observed in the
               sample window (data.observedProducers.measured).
            3. #920's labelled registry/assumed constant — only when a chain
               has produced nothing observable at all.
            Tiers 2/3 both need the fetch to resolve (tier 2 is fetch-derived,
            and only after the fetch do we know tier 2 has nothing to offer),
            so non-RPC chains now show "Measuring…" briefly too — unlike
            before #935, when the registry constant rendered instantly. That
            trade is deliberate: rendering the registry number first and then
            swapping to the observed one a moment later would show chain
            747's "73 of 108" for a beat before "3 of 4" replaces it, which
            is worse than a brief loading label. */}
        <div>
          <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
            Quorum
          </h3>
          {!expectsLiveQuorum ? (
            loading ? (
              <p className="text-sm text-[var(--text-tertiary)]">Measuring…</p>
            ) : data?.observedProducers?.measured ? (
              <>
                <p className="text-sm text-[var(--text-primary)]">
                  {data.observedProducers.value.quorum} of {data.observedProducers.value.producers.length}
                </p>
                <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                  <ObservedProducersTag />
                  <span title={OBSERVED_PRODUCER_BASIS_NOTE} className="text-xs text-[var(--text-tertiary)]">
                    lower bound on the registered set — not the masternode list
                  </span>
                </div>
                <span className="block text-xs text-[var(--text-tertiary)] mt-0.5">
                  sample: blocks {data.observedProducers.value.windowStartBlock.toLocaleString()}–
                  {data.observedProducers.value.windowEndBlock.toLocaleString()}
                </span>
              </>
            ) : (
              <>
                <p className="text-sm text-[var(--text-primary)]">
                  {quorum.quorum} of {quorum.masternodeCount}
                </p>
                <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                  <SourceTag source={quorum.source} />
                  <span className="text-xs text-[var(--text-tertiary)]">threshold, not observed</span>
                </div>
              </>
            )
          ) : loading ? (
            <p className="text-sm text-[var(--text-tertiary)]">Measuring live…</p>
          ) : liveQuorum && liveQuorum.measured ? (
            <>
              <p className="text-sm text-[var(--text-primary)]">
                {liveQuorum.value.quorum} of {liveQuorum.value.masternodeCount}
                <span className="text-[var(--text-tertiary)]">
                  {' '}
                  · {liveQuorum.value.standby} standby · {liveQuorum.value.penalized} penalized
                </span>
              </p>
              <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                <LiveMeasuredTag />
                <span title={LIVE_QUORUM_BASIS_NOTE} className="text-xs text-[var(--text-tertiary)]">
                  {CEIL_QUORUM_CHAIN_IDS.has(chainId) ? '⌈2n/3⌉' : '⌊2n/3⌋+1'} of the live active set — formula, not chain-reported
                </span>
              </div>
              <span className="block text-xs text-[var(--text-tertiary)] mt-0.5">
                block {liveQuorum.value.blockNumber.toLocaleString()}
                {liveQuorum.value.epoch != null ? ` · epoch ${liveQuorum.value.epoch.toLocaleString()}` : ''}
              </span>
            </>
          ) : (
            <UnmeasuredChip
              label="Quorum: unmeasured"
              reason={
                liveQuorum && !liveQuorum.measured
                  ? liveQuorum.reason
                  : fetchError ?? 'The live quorum request completed without returning a payload.'
              }
            />
          )}
          {/* #955 R8: the per-tile "Observed QC: unmeasured" chip is
              retired — see the panel-wide footer below, rendered once. */}
        </div>

        {/* 4. Validator set — real on mainnet, Unmeasured elsewhere. */}
        <div>
          <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
            Validator set
          </h3>
          {loading ? (
            <p className="text-sm text-[var(--text-tertiary)]">Loading…</p>
          ) : fetchError ? (
            <p role="alert" className="text-sm text-[var(--critical)]">
              {fetchError}
            </p>
          ) : !data ? (
            <UnmeasuredChip reason="The validator-set request completed without returning a payload, so no snapshot of skynet.masternode_snapshots was read for this chain." />
          ) : data.validatorSet.measured ? (
            <p className="text-sm text-[var(--text-primary)]">
              {data.validatorSet.value.active} active
              <span className="text-[var(--text-tertiary)]">
                {' '}
                · {data.validatorSet.value.standby} standby · {data.validatorSet.value.penalized} penalized
              </span>
              <span className="block text-xs text-[var(--text-tertiary)] mt-0.5">
                epoch {data.validatorSet.value.epoch.toLocaleString()}
                {chainId === 50 ? ' (mainnet only)' : ''}
              </span>
              {data.validatorSet.value.addresses && data.validatorSet.value.addresses.length > 0 && (
                <span className="block text-xs font-mono text-[var(--text-tertiary)] mt-0.5 break-all">
                  Seated: {data.validatorSet.value.addresses.map((a) => truncateAddress(a)).join(', ')}
                </span>
              )}
            </p>
          ) : (
            <UnmeasuredChip reason={data.validatorSet.reason} />
          )}
        </div>

        {/* 5-7. Penalized validators / Missed rounds / Round & commit status
            (#941) — TIER 1 ONLY fields: no observed/registry fallback exists
            for any of them, so a chain without a configured RPC can NEVER
            measure them, structurally (not just "not yet"). #949: rendering
            that as three separate "Unmeasured, no RPC" cells (36-42 chars
            each) is poor value on a chain like 6161/747 — four quarter-width
            cells to say "we cannot measure four things here". Per Fable's
            "absence is a designed state" principle, a fact absent for the
            WHOLE scope collapses to one line rather than N chips; see the
            single footer note below the grid, rendered exactly when
            `!expectsLiveQuorum`. These three tiles therefore only render at
            all when `expectsLiveQuorum` is true — unchanged in that case
            (verified on chain 50, which has genuine per-tile content and
            must not regress). */}
        {expectsLiveQuorum && (
          <>
            <div>
              <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
                Penalized validators
              </h3>
              {loading ? (
                <p className="text-sm text-[var(--text-tertiary)]">Measuring live…</p>
              ) : liveQuorum && liveQuorum.measured ? (
                <>
                  {liveQuorum.value.penalizedAddresses.length > 0 ? (
                    <ul className="space-y-0.5">
                      {liveQuorum.value.penalizedAddresses.map((addr) => {
                        const match = matchValidatorToCoinbase(addr, coinbaseCounts);
                        return (
                          <li
                            key={addr}
                            className="font-mono text-xs text-[var(--text-primary)] flex items-center gap-1 flex-wrap"
                          >
                            {truncateValidatorAddress(addr)}
                            {match.matched && (
                              <InlineNote
                                summary={`↔ ${match.nodeCount} monitored node${match.nodeCount === 1 ? '' : 's'}`}
                                detail={COINBASE_MATCH_CAVEAT}
                              />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="text-sm text-[var(--text-primary)]">0 penalized</p>
                  )}
                  <div className="mt-1">
                    <LiveMeasuredTag />
                  </div>
                </>
              ) : (
                <UnmeasuredBlock
                  reason={
                    liveQuorum && !liveQuorum.measured
                      ? liveQuorum.reason
                      : fetchError ?? 'The live masternode request completed without returning a payload.'
                  }
                />
              )}
            </div>

            {/* 6. Missed rounds this epoch (#941) — per-validator
                accountability, authoritative and client-independent (see
                lib/xdpos-panel.ts's missedRoundsFromRpcResult doc comment).
                An empty MissedRounds array from a live response is a REAL
                measured 0 — visually and structurally distinct from
                Unmeasured below, never rendered the same way. */}
            <div>
              <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
                Missed rounds (this epoch)
              </h3>
              {loading ? (
                <p className="text-sm text-[var(--text-tertiary)]">Measuring live…</p>
              ) : data?.missedRounds.measured ? (
                <>
                  <p className="text-sm text-[var(--text-primary)]">
                    {data.missedRounds.value.missedCount} missed
                    <span className="text-[var(--text-tertiary)]">
                      {' '}
                      · epoch round {data.missedRounds.value.epochRound.toLocaleString()}
                    </span>
                  </p>
                  {data.missedRounds.value.missedCount > 0 && (
                    <ul className="mt-1 space-y-0.5">
                      {data.missedRounds.value.byValidator.map((v) => {
                        const match = matchValidatorToCoinbase(v.miner, coinbaseCounts);
                        return (
                          <li
                            key={v.miner}
                            className="font-mono text-xs text-[var(--text-primary)] flex items-center gap-1 flex-wrap"
                          >
                            {truncateValidatorAddress(v.miner)}
                            <span className="text-[var(--text-tertiary)]">×{v.missed}</span>
                            {match.matched && (
                              <InlineNote
                                summary={`↔ ${match.nodeCount} monitored node${match.nodeCount === 1 ? '' : 's'}`}
                                detail={COINBASE_MATCH_CAVEAT}
                              />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  <div className="mt-1">
                    <LiveMeasuredTag note="Fetched live from this chain's own RPC (XDPoS_getMissedRoundsInEpochByBlockNum) and cached briefly." />
                  </div>
                </>
              ) : (
                <UnmeasuredBlock
                  reason={unmeasuredReasonOf(
                    data?.missedRounds,
                    fetchError ?? 'The missed-rounds request completed without returning a payload.'
                  )}
                />
              )}
            </div>

            {/* 7. Round + commit status of the latest observed block, and the
                derived timeout rate (#941). Round and Number diverge because
                XDPoS v2 began mid-chain; the timeout rate needs TWO samples
                over time, so it is Unmeasured (naming "no prior sample yet")
                on this process's first observation for the chain — never a
                fabricated rate from one data point. */}
            <div>
              <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
                Round &amp; commit status
              </h3>
              {loading ? (
                <p className="text-sm text-[var(--text-tertiary)]">Measuring live…</p>
              ) : data?.v2Block.measured ? (
                <>
                  <p className="text-sm text-[var(--text-primary)]">
                    Round {data.v2Block.value.round.toLocaleString()}
                    <span className="text-[var(--text-tertiary)]">
                      {' '}
                      · block {data.v2Block.value.number.toLocaleString()}
                    </span>
                  </p>
                  <p className="text-xs mt-0.5">
                    {data.v2Block.value.committed ? (
                      <span className="text-[var(--success)]">● Committed</span>
                    ) : (
                      <span className="text-[var(--critical)]">○ Not committed</span>
                    )}
                  </p>
                  <div className="mt-1">
                    <LiveMeasuredTag note="Fetched live from this chain's own RPC (XDPoS_getV2BlockByNumber) and cached briefly." />
                  </div>
                  <div className="mt-1.5">
                    {data.timeoutRate.measured ? (
                      <p className="text-xs text-[var(--text-tertiary)]">
                        Timeout rate {Math.round(data.timeoutRate.value.timeoutRate * 100)}%
                        <span>
                          {' '}
                          ({data.timeoutRate.value.blocksProduced}/{data.timeoutRate.value.roundsElapsed} rounds
                          since the last sample produced a committed block)
                        </span>
                      </p>
                    ) : (
                      <UnmeasuredBlock label="Timeout rate: unmeasured" reason={data.timeoutRate.reason} />
                    )}
                  </div>
                </>
              ) : (
                <UnmeasuredBlock
                  reason={unmeasuredReasonOf(
                    data?.v2Block,
                    fetchError ?? 'The v2-block request completed without returning a payload.'
                  )}
                />
              )}
            </div>
          </>
        )}

        {/* 8. Validator rotation (#942 part 2, revised #947) — two tiers,
            labelled differently, never merged:
              - RPC chains (expectsLiveQuorum): the authoritative source
                already ships above (#941's Missed rounds tile) — this tile
                just points there rather than re-deriving or duplicating it.
              - Non-RPC chains: #947 found the globally-inferred cycle does
                NOT fit the full window (live-measured 2026-08-01: every
                such chain with production showed MORE deviations than full
                cycles observed, 2.6x-7.15x) — a model disagreeing with the
                data at least as often as it agrees. `rotationReliability`
                gates this: reliable renders the cycle + a CAPPED deviation
                list (defense in depth, #936's own treatment); unreliable
                WITHDRAWS the cycle/deviations rendering and falls back to
                `staleProducers` — cycle members that produced NOTHING
                within #946's own sealing window, a real defensible fact
                that reuses that window rather than inventing a second
                threshold. Never a "next validator" prediction either way
                (#913 rejected that). */}
        <div>
          <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
            Validator rotation
          </h3>
          {expectsLiveQuorum ? (
            <p className="text-xs text-[var(--text-tertiary)]">
              This chain has a configured RPC — see “Missed rounds” above for the authoritative per-validator
              record. Sequence order is not exposed by that RPC and is not inferred here.
            </p>
          ) : loading ? (
            <p className="text-sm text-[var(--text-tertiary)]">Measuring…</p>
          ) : data?.observedRotation?.measured ? (
            data.rotationReliability && !data.rotationReliability.reliable ? (
              <RotationUnreliableFallback
                reliability={data.rotationReliability}
                staleProducers={data.staleProducers}
                sealingWindow={data.sealingWindow}
                coinbaseCounts={coinbaseCounts}
              />
            ) : (
              <>
                <p className="font-mono text-xs text-[var(--text-primary)] break-all">
                  {data.observedRotation.value.cycle.map((addr, i) => (
                    <span key={addr}>
                      {i > 0 && <span className="text-[var(--text-tertiary)]"> → </span>}
                      {truncateValidatorAddress(addr)}
                    </span>
                  ))}
                </p>
                <span className="block text-xs text-[var(--text-tertiary)] mt-0.5">
                  {data.observedRotation.value.fullCyclesObserved} full cycle
                  {data.observedRotation.value.fullCyclesObserved === 1 ? '' : 's'} observed ·{' '}
                  {data.observedRotation.value.deviations.length === 0
                    ? 'no deviation in this window'
                    : `${data.observedRotation.value.deviations.length} deviation${
                        data.observedRotation.value.deviations.length === 1 ? '' : 's'
                      }`}
                </span>
                {data.observedRotation.value.deviations.length > 0 && (
                  <DeviationList deviations={data.observedRotation.value.deviations} coinbaseCounts={coinbaseCounts} />
                )}
                <div className="mt-1">
                  <ObservedRotationTag />
                </div>
                <ReasonDetails summary="limits of this data" reason={OBSERVED_ROTATION_BASIS_NOTE} />
              </>
            )
          ) : (
            <UnmeasuredBlock
              reason={unmeasuredReasonOf(
                data?.observedRotation ?? undefined,
                fetchError ?? 'The observed-rotation request completed without returning a payload.'
              )}
            />
          )}
        </div>
      </div>

      {/* #949 — the collapsed "Not measurable" footer for the three TIER-1-
          ONLY fields (Penalized validators / Missed rounds / Round & commit
          status) that structurally can never be measured on a chain with no
          configured RPC. Only ever rendered when those three tiles are
          NOT — the two are mutually exclusive on `expectsLiveQuorum`, so a
          chain never shows both the individual tiles and this note. */}
      {!expectsLiveQuorum && (
        <UnmeasurableSetFooter
          chainId={chainId}
          fields={['Penalized validators', 'Missed rounds (this epoch)', 'Round & commit status']}
          reason={`has no dedicated RPC endpoint configured (chainSpecificRpcUrl returned null) — penalized-validator addresses need a live XDPoS_getMasternodesByNumber call, missed-round counts need XDPoS_getMissedRoundsInEpochByBlockNum, and round/commit status needs XDPoS_getV2BlockByNumber. None of these have an observed/registry fallback the way producer identity and quorum do.`}
        />
      )}

      {/* #955 R8 — the "Observed QC: unmeasured" chip previously rendered
          on EVERY chain's Quorum tile (its only possible value — no writer
          has ever recorded an observed QC signature: skynet.qc_metrics has
          0 rows, node_metrics.qc_valid has 0 non-null values across 24M+
          rows). A chip whose only possible state is "unmeasured" teaches a
          reader to ignore unmeasured chips, devaluing the ones that carry
          real information. Stated ONCE here instead, in the method footer
          — a narrow, deliberate exception to "always show the basis per
          instance": this basis is permanent and structural, not a
          transient absence, and the note returns to being a per-instance
          chip automatically the moment qc_metrics gains a single row
          (nothing here special-cases that; it just stops being true). */}
      <div className="mt-3 pt-3 border-t border-[var(--border-subtle)]">
        <ReasonDetails summary="Observed QC signatures: not recorded anywhere in this system" reason={QC_UNMEASURED_REASON} />
      </div>
    </section>
  );
}

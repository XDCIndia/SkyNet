'use client';

import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { truncateAddress } from '@/lib/ui-utils';
import {
  computeEpochProgress,
  crossCheckEpoch,
  quorumPanelInfo,
  LIVE_QUORUM_BASIS_NOTE,
  OBSERVED_PRODUCER_BASIS_NOTE,
  type ChainParamSource,
  type EpochCrossCheck,
  type LiveQuorumInfo,
  type ObservedProducerSet,
} from '@/lib/xdpos-panel';
import { hasConfiguredRpcEnvKey } from '@/lib/chains';
import type { Measured } from '@/lib/measured-contract';
import type { ValidatorSetCounts } from '@/lib/xdpos-panel';

export interface XdposConsensusPanelProps {
  chainId: number;
  chainLabel: string;
  /** The chain's own observed height (e.g. bestBlocks[chainId]) — null when unknown. */
  blockNumber: number | null;
  /** Latest observed block producer for this chain (WS `blocks` channel `miner`). */
  latestProducer: string | null | undefined;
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
function LiveMeasuredTag() {
  return (
    <span
      title="Fetched live from this chain's own configured RPC endpoint (XDPoS_getMasternodesByNumber) and cached briefly — not a lib/chains.ts constant."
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

function crossCheckNote(cc: EpochCrossCheck): string | null {
  if (cc.status === 'agree') return null; // silent when it agrees — nothing to flag
  return cc.note;
}

/**
 * XDPoS consensus panel (#913 phase 2) — the honest substitute for a
 * "current validator / next validator / live quorum" panel that cannot be
 * built from what SkyNet ingests (no consensus fields over ethstats, no
 * per-chain XDPoS RPC, QC signatures never written anywhere). Exactly four
 * elements, each labelled as derived/assumed rather than measured:
 *
 *   1. Latest block producer — a past fact, not a claim about who is
 *      validating now.
 *   2. (Next validator is intentionally absent — see the epic: inferring it
 *      from round-robin order would look authoritative and be wrong.)
 *   3. Quorum threshold — a constant labelled registry_verified /
 *      registry_unverified / assumed_default (see lib/xdpos-panel.ts's
 *      ChainParamSource); observed QC signatures always render Unmeasured.
 *   4. Validator set — real on mainnet, Unmeasured everywhere else.
 */
export default function XdposConsensusPanel({
  chainId,
  chainLabel,
  blockNumber,
  latestProducer,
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
  const epoch = blockNumber != null ? computeEpochProgress({ blockNumber, epochLength: quorum.epochLength }) : null;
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

        {/* 3a. Epoch progress — derived from registry epochLength + observed height. */}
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
              <div className="mt-1 flex items-center gap-1.5">
                <SourceTag source={quorum.source} />
                {cc && cc.status !== 'agree' && (
                  <span
                    title={crossCheckNote(cc) ?? undefined}
                    className="text-xs text-[var(--text-muted)]"
                  >
                    {cc.status === 'disagree' ? '⚠ cross-check disagrees' : 'no cross-check available'}
                  </span>
                )}
              </div>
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
                  ⌊2n/3⌋+1 of the live active set — formula, not chain-reported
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
          <div className="mt-1.5">
            {!quorum.observedQuorum.measured && (
              <UnmeasuredChip label="Observed QC: unmeasured" reason={quorum.observedQuorum.reason} />
            )}
          </div>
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
                epoch {data.validatorSet.value.epoch.toLocaleString()} (mainnet only)
              </span>
            </p>
          ) : (
            <UnmeasuredChip reason={data.validatorSet.reason} />
          )}
        </div>
      </div>
    </section>
  );
}

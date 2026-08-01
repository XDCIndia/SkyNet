/**
 * Observed-production sealing determination (#946) + the rotation-tile
 * honesty fix it doubles as the basis for (#947).
 *
 * ── The problem this replaces ───────────────────────────────────────────
 * #945 shipped `NodeRole` states keyed off self-reported `mining`, but
 * `mining IS TRUE` is 0 across the ENTIRE fleet (verified live 2026-08-01:
 * chains 50, 51, 20931, 34093 all 0 true) — nothing reports itself as
 * sealing over ethstats, so "Validator (sealing)" was unreachable even on
 * chains demonstrably producing blocks. Block production
 * (`skynet.stats_blocks.miner`) is ground truth and available for every
 * chain, RPC or not — this module derives sealing from THAT instead.
 *
 * ── The constraint a naive "10 minutes" window breaks ───────────────────
 * A validator in an N-node rotation produces roughly once every
 * `blockPeriod × N` (mainnet: 2s × 108 ≈ 216s; chain 747: 2s × 4 ≈ 8s). A
 * constant window is wrong in both directions across this fleet's chains —
 * this module derives the window from each chain's OWN measured period and
 * OWN observed validator-set size (#935's `ObservedProducerSet.producers`
 * length), never a fleet-wide constant.
 *
 * ── Why the tolerance is 4 turns, not a round number ────────────────────
 * Measured live 2026-08-01 against every chain in the fleet with production
 * (5,000-block window, gap between an address's OWN consecutive blocks,
 * expressed in units of that chain's observed producer count):
 *
 *   chain    producers   gaps observed (in turns)
 *   50       108         0.32–3.32, overwhelmingly 0.97–1.00; one 15.19 outlier
 *   51       25          0.92–3.72, overwhelmingly 0.96–1.00; one 35.16 outlier
 *   20931    4           1.00, 2.00, one 3.00
 *   34093    8           0.50–2.00
 *   50399    4           1.00, 2.00, one 3.00
 *
 * Every chain shows the SAME shape: routine noise (timeouts, fractional
 * turns from other validators' own timeouts shifting the schedule) tops out
 * at roughly 3–3.7 turns, and a genuine dropout does not land near that
 * boundary — it jumps to 15+ or 35+ turns. There is a clear cliff, not a
 * continuum, between "occasional timeout" and "actually gone". 4 turns
 * (i.e. tolerating up to 3 missed turns before declaring "not sealing") sits
 * just above every chain's observed noise ceiling and far below every
 * observed real dropout — the same falsifiable-against-data posture #913
 * demanded after two invented threshold sets inverted on real client
 * artifacts. This constant is deliberately fleet-wide (not per-chain): the
 * *shape* of the noise/dropout gap held identically across every chain
 * measured, from a 4-validator testnet to a 108-validator mainnet.
 */

import { measuredValue, unmeasured, type Measured } from './measured-contract';

// ---------------------------------------------------------------------------
// Block period — measured from stats_blocks (non-RPC chains). RPC chains
// (50/51) get a MORE authoritative period from #944's XDPoS_networkInformation
// instead; callers prefer that source and only reach this one when it is
// unavailable — see app/api/v1/stats/observed-producers/route.ts.
// ---------------------------------------------------------------------------

/** Same shape/outlier-guard as app/api/v1/stats/chain-tip/route.ts's own
 *  historical_period_ms SQL (positive interval, <= 120s) — but computed here
 *  in JS against rows lib/observed-chain-activity.ts already fetched, so no
 *  additional scan over stats_blocks is issued for this. */
const PERIOD_SAMPLE_BLOCKS = 31;
const PERIOD_MAX_INTERVAL_SECONDS = 120;

export interface BlockSample {
  number: number;
  block_ts: string | null;
}

/**
 * Measure a chain's own inter-block interval (seconds) from its most recent
 * ~30 usable gaps. `rows` may be in any order and may include more than
 * `PERIOD_SAMPLE_BLOCKS` rows (the caller's 5,000-block window) — this
 * function takes only the newest slice, mirroring the chain-tip route's own
 * `LIMIT 31`. `unmeasured` (naming the chain) when fewer than 2 usable
 * intervals exist — never a fabricated period.
 */
export function deriveObservedBlockPeriod(chainId: number, rows: readonly BlockSample[]): Measured<number> {
  const withTs = rows
    .filter((r): r is { number: number; block_ts: string } => r.block_ts != null)
    .sort((a, b) => b.number - a.number)
    .slice(0, PERIOD_SAMPLE_BLOCKS)
    .sort((a, b) => a.number - b.number);

  const intervals: number[] = [];
  for (let i = 1; i < withTs.length; i++) {
    const prevMs = Date.parse(withTs[i - 1]!.block_ts);
    const currMs = Date.parse(withTs[i]!.block_ts);
    if (!Number.isFinite(prevMs) || !Number.isFinite(currMs)) continue;
    const deltaSeconds = (currMs - prevMs) / 1000;
    if (deltaSeconds > 0 && deltaSeconds <= PERIOD_MAX_INTERVAL_SECONDS) intervals.push(deltaSeconds);
  }

  if (intervals.length === 0) {
    return unmeasured<number>(
      `Chain ${chainId} has fewer than 2 usable (positive, <= ${PERIOD_MAX_INTERVAL_SECONDS}s) inter-block intervals in its most recent ${PERIOD_SAMPLE_BLOCKS} blocks — cannot measure a block period from skynet.stats_blocks.`
    );
  }
  const avg = intervals.reduce((sum, v) => sum + v, 0) / intervals.length;
  return measuredValue(avg);
}

// ---------------------------------------------------------------------------
// Expected turn interval + tolerance — see this module's header for the
// data behind SEALING_TOLERANCE_TURNS.
// ---------------------------------------------------------------------------

/** Missed turns tolerated before "produced recently" flips to "not
 *  currently sealing" — see this module's header comment for the measured
 *  gap distribution that justifies 4 (routine noise tops out ~3–3.7 turns
 *  across every chain measured; real dropouts jump to 15+/35+ turns). */
export const SEALING_TOLERANCE_TURNS = 4;

export interface SealingBasis {
  chainId: number;
  /** This chain's own measured block period, seconds. */
  periodSeconds: number;
  periodSource: 'rpc_measured' | 'stats_blocks_measured';
  /** #935's observed producer-set size for this chain — the rotation size. */
  validatorSetSize: number;
  toleranceTurns: number;
  /** periodSeconds * validatorSetSize * toleranceTurns — the "produced
   *  recently" cutoff. Show this in the UI: "not sealing" only means
   *  anything alongside the window it's measured against. */
  windowSeconds: number;
}

/**
 * Combine a chain's period (whichever source resolved it) with its observed
 * validator-set size into the sealing window, or `unmeasured` (naming
 * whichever input is missing) when either is unavailable. Per the epic's
 * explicit constraint: a chain with no observable production basis cannot
 * report a sealing verdict at all — this is the gate that enforces that,
 * upstream of any per-address determination.
 */
export function resolveSealingBasis(params: {
  chainId: number;
  period: Measured<number>;
  periodSource: 'rpc_measured' | 'stats_blocks_measured';
  validatorSetSize: Measured<number>;
  toleranceTurns?: number;
}): Measured<SealingBasis> {
  const { chainId, period, periodSource, validatorSetSize, toleranceTurns = SEALING_TOLERANCE_TURNS } = params;
  if (!period.measured) {
    return unmeasured<SealingBasis>(
      `Chain ${chainId} has no measured block period (${period.reason}) — cannot derive an expected sealing turn interval, so no sealing/not-sealing verdict can be rendered for this chain.`
    );
  }
  if (!validatorSetSize.measured) {
    return unmeasured<SealingBasis>(
      `Chain ${chainId} has no observed validator-set size (${validatorSetSize.reason}) — cannot derive an expected sealing turn interval, so no sealing/not-sealing verdict can be rendered for this chain.`
    );
  }
  const windowSeconds = period.value * validatorSetSize.value * toleranceTurns;
  return measuredValue<SealingBasis>({
    chainId,
    periodSeconds: period.value,
    periodSource,
    validatorSetSize: validatorSetSize.value,
    toleranceTurns,
    windowSeconds,
  });
}

// ---------------------------------------------------------------------------
// Per-address sealing state — the core #946 determination.
// ---------------------------------------------------------------------------

export type AddressSealingState =
  /** Produced within the window AND exactly one live monitored node carries
   *  this coinbase — the instance IS identifiable. */
  | { state: 'sealing'; lastBlockNumber: number; ageSeconds: number }
  /** Produced within the window but N > 1 live monitored nodes carry this
   *  coinbase — the address is sealing, the instance is not determinable.
   *  Never pick one; never mark all N. */
  | { state: 'ambiguous'; nodeCount: number; lastBlockNumber: number; ageSeconds: number }
  /** Has produced historically (a real, known producer) but not within the
   *  expected window — an ordinary, not-alarming "not right now". */
  | { state: 'not_sealing'; lastBlockNumber: number; ageSeconds: number; windowSeconds: number; toleranceTurns: number };

/**
 * Resolve one address's sealing state from its own last-produced block, the
 * chain's sealing window, and how many live monitored nodes carry it as
 * coinbase. Callers only invoke this for addresses already known to be
 * real, historical producers (`ObservedProducerSet` membership) — an
 * address that has NEVER produced stays `follower` at the `NodeRole` layer
 * (lib/stats-row.ts), never routed through here at all.
 *
 * `nowMs` is an explicit parameter (never `Date.now()` internally) — same
 * discipline as `lib/chain-tip-age.ts`'s `measureChainTipAge`, and for the
 * same reason: if an entire chain stops producing, comparing against that
 * chain's OWN frozen tip timestamp would make its last producer look
 * perpetually "just sealed" instead of revealing the chain went dark. Real
 * wall-clock time is what actually detects that.
 */
export function deriveAddressSealingState(params: {
  lastBlockNumber: number;
  lastBlockTs: string;
  nodeCount: number;
  windowSeconds: number;
  toleranceTurns: number;
  nowMs: number;
}): AddressSealingState {
  const { lastBlockNumber, lastBlockTs, nodeCount, windowSeconds, toleranceTurns, nowMs } = params;
  const lastMs = Date.parse(lastBlockTs);
  const ageSeconds = Number.isFinite(lastMs) ? Math.max(0, (nowMs - lastMs) / 1000) : Number.POSITIVE_INFINITY;

  if (ageSeconds > windowSeconds) {
    return { state: 'not_sealing', lastBlockNumber, ageSeconds, windowSeconds, toleranceTurns };
  }
  if (nodeCount > 1) {
    return { state: 'ambiguous', nodeCount, lastBlockNumber, ageSeconds };
  }
  return { state: 'sealing', lastBlockNumber, ageSeconds };
}

// ---------------------------------------------------------------------------
// #947 — the SAME "has this address produced within the expected window"
// primitive, reused (not reinvented) to replace the Validator Rotation
// tile's per-block "expected X, got Y" deviation model, which does not fit
// the data (see assessRotationReliability below).
// ---------------------------------------------------------------------------

export interface StaleProducer {
  miner: string;
  lastBlockNumber: number;
  ageSeconds: number;
  windowSeconds: number;
  toleranceTurns: number;
}

/**
 * The one signal #947 calls "unambiguous": a validator that has produced
 * NOTHING across a window where the chain's own rotation says it should
 * have produced repeatedly. Reuses `deriveAddressSealingState`'s window
 * arithmetic against every known cycle member — this is a real, defensible
 * fact (an address gone quiet), unlike a per-block "expected X got Y"
 * comparison against a single globally-inferred order that this epic's own
 * data shows does not hold (see assessRotationReliability).
 */
export function deriveStaleProducers(params: {
  cycle: readonly string[];
  /** Lowercased address -> its last known block, from the SAME
   *  ObservedProducerSet.producers this module already threads
   *  lastBlockNumber/lastBlockTs through. */
  lastByAddress: ReadonlyMap<string, { lastBlockNumber: number; lastBlockTs: string }>;
  windowSeconds: number;
  toleranceTurns: number;
  nowMs: number;
}): StaleProducer[] {
  const { cycle, lastByAddress, windowSeconds, toleranceTurns, nowMs } = params;
  const out: StaleProducer[] = [];
  for (const miner of cycle) {
    const last = lastByAddress.get(miner);
    if (!last) continue; // no last-block data for this member — nothing to assess
    const lastMs = Date.parse(last.lastBlockTs);
    const ageSeconds = Number.isFinite(lastMs) ? Math.max(0, (nowMs - lastMs) / 1000) : Number.POSITIVE_INFINITY;
    if (ageSeconds > windowSeconds) {
      out.push({ miner, lastBlockNumber: last.lastBlockNumber, ageSeconds, windowSeconds, toleranceTurns });
    }
  }
  return out;
}

/**
 * #947 — whether the globally-inferred rotation `cycle` is even a fit for
 * the FULL window it was checked against, not just the small sample it was
 * established from. Live-measured 2026-08-01 across every non-RPC chain
 * with production (747, 20931, 34093, 50399, 550055, 6161, 20777, 87637):
 * EVERY one showed more deviations than full cycles observed (ratios from
 * ~2.6x to ~7.15x) over the full 5,000-block window, even though the
 * ORIGINAL 12-block sample that motivated #942 part 2 was a clean,
 * zero-deviation 4-cycle — XDPoS rotates by round and the order legitimately
 * changes across epochs, so one globally-inferred fixed cycle mismatches
 * almost everywhere once the window is large enough to cross an epoch
 * boundary. `deviations.length > fullCyclesObserved` (averaging one or more
 * "deviations" per cycle) is therefore the literal, data-justified
 * unreliability bound: a model disagreeing with the data at least as often
 * as it agrees is not describing anything. Below that ratio the sequence
 * claim may still be presentable; at/above it, callers must withdraw the
 * cycle/deviation rendering entirely (see XdposConsensusPanel.tsx) rather
 * than show a number this large as fact.
 */
export function assessRotationReliability(rotation: {
  fullCyclesObserved: number;
  deviations: readonly unknown[];
}): { reliable: boolean; reason: string } {
  const { fullCyclesObserved, deviations } = rotation;
  if (fullCyclesObserved <= 0) {
    return {
      reliable: false,
      reason: 'Fewer than one full cycle observed in this window — not enough repetition to validate the inferred order against.',
    };
  }
  const reliable = deviations.length <= fullCyclesObserved;
  return {
    reliable,
    reason: reliable
      ? `${deviations.length} deviation${deviations.length === 1 ? '' : 's'} against ${fullCyclesObserved} full cycle${fullCyclesObserved === 1 ? '' : 's'} observed — within the model's own consistency bound.`
      : `${deviations.length.toLocaleString()} deviations against ${fullCyclesObserved.toLocaleString()} full cycles observed — more deviations than cycles means the inferred order does not describe this window; it is measured as unreliable rather than rendered as fact.`,
  };
}

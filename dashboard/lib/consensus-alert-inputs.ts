/**
 * Consensus alert inputs + pure evaluators (#1140, #1162, #1169).
 *
 * Seven alert condition types read XDPoS consensus data that already exists
 * elsewhere in SkyNet:
 *
 *   penalty_applied      skynet.penalty_events        (lib/penalty-tracker.ts)
 *   round_timeout_rate   deriveTimeoutRate()          (lib/xdpos-panel.ts)
 *   quorum_margin        live active set vs quorum    (lib/xdpos-panel.ts)
 *   gap_block_streak     skynet.gap_blocks            (services/consensus-war-room.ts)
 *   chain_tip_stale      measureChainTipAge()         (lib/chain-tip-age.ts)
 *   missed_seal_rate     skynet.sealing_stats         (lib/sealing-accountability.ts)
 *   missed_seal_streak   skynet.sealing_stats
 *
 * Measured/unmeasured contract (lib/measured-contract.ts): every input is a
 * `Measured<T>`. An unmeasured input makes the whole evaluation unmeasured and
 * the engine fires nothing, creates nothing and resolves nothing for that rule
 * on that tick. Missing data is never read as "healthy" or as "breaching".
 *
 * Everything below `evaluateConsensusRule` is pure. All I/O sits behind the
 * injectable `ConsensusInputs` interface; `defaultConsensusInputs` is the only
 * place that touches the DB, RPC or the in-process cache.
 */

import { measuredValue, unmeasured, type Measured } from './measured-contract';
import {
  chainParamSource,
  deriveTimeoutRate,
  liveQuorumFromRpcResult,
  quorumPanelInfo,
  v2BlockFromRpcResult,
  type LiveQuorumInfo,
  type TimeoutRateInfo,
  type V2BlockSample,
} from './xdpos-panel';
import { query, queryAll } from './db';
import { callXdposRpc } from './xdpos-rpc';
import { memGet, memSet } from './cache';
import { setMissedSealGauges } from './metrics';
import { measureChainTipAge, formatDurationHuman } from './chain-tip-age';
import {
  recentSealingRows,
  registeredCoinbases,
  type SealingStatRow,
} from './db/queries/sealing-stats';

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export const CONSENSUS_ALERT_TYPES = [
  'penalty_applied',
  'round_timeout_rate',
  'quorum_margin',
  'gap_block_streak',
  'chain_tip_stale',
  'missed_seal_rate',
  'missed_seal_streak',
] as const;

export type ConsensusAlertType = (typeof CONSENSUS_ALERT_TYPES)[number];

export function isConsensusAlertType(t: string): t is ConsensusAlertType {
  return (CONSENSUS_ALERT_TYPES as readonly string[]).includes(t);
}

/** The slice of an alert rule the evaluators read. */
export interface ConsensusRuleInput {
  conditionType: ConsensusAlertType;
  thresholdValue: number;
  /** penalty_applied/gap_block_streak: look-back minutes. missed_seal_*: window of N epochs. */
  durationMinutes: number;
}

export interface ConsensusCandidate {
  /** Stable dedup key, appended to `<rule>:<condition>:` by the engine. */
  fingerprintKey: string;
  nodeName: string;
  message: string;
  value: number;
}

export interface ConsensusEvaluation {
  /** Candidates currently breaching. */
  candidates: ConsensusCandidate[];
  /** Raw sampled values, returned by the dry-run route. */
  sampled: Record<string, unknown>;
  /**
   * Current value per fingerprint key, breaching or not, for hysteresis: a
   * firing alert stays active inside the dead band until the value crosses
   * restore_threshold_value (see `holdsInDeadBand`).
   */
  currentValues: Record<string, number>;
}

export interface PenaltyRow {
  address: string;
  epoch: number;
  detectedAt: string;
}

export interface GapBlockRow {
  blockNumber: number;
  detectedAt: string;
}

export interface ChainHead {
  chainId: number;
  number: number;
  timestampMs: number;
}

export interface SealingRow {
  epoch: number;
  address: string;
  assigned: number;
  missed: number;
}

export interface ConsensusInputs {
  chainId: number;
  now(): Date;
  penaltyEvents(sinceMinutes: number): Promise<Measured<PenaltyRow[]>>;
  /** `record` false (dry run) must not store the sample used for the next delta. */
  timeoutRate(chainId: number, record: boolean): Promise<Measured<TimeoutRateInfo>>;
  liveQuorum(chainId: number): Promise<Measured<LiveQuorumInfo>>;
  gapBlocks(): Promise<Measured<GapBlockRow[]>>;
  chainHead(chainId: number): Promise<Measured<ChainHead>>;
  sealingRows(epochs: number): Promise<Measured<SealingRow[]>>;
  /** Lower-case 0x coinbases of registered nodes. */
  registeredAddresses(): Promise<Measured<Set<string>>>;
}

// ─────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────

export const DEFAULT_CHAIN_TIP_STALE_SECONDS = 300;
export const MAX_SEAL_WINDOW_EPOCHS = 50;

/** Share (%) of masternodes missing in one epoch above which the epoch is `network_wide`. */
export function networkWidePct(): number {
  const v = Number.parseFloat(process.env.MISS_NETWORK_WIDE_PCT || '');
  return Number.isFinite(v) && v > 0 && v <= 100 ? v : 33;
}

/** 'registered' (default) = addresses of registered nodes; 'all' = whole active set. */
export function missedSealScope(): 'registered' | 'all' {
  return process.env.MISSED_SEAL_SCOPE === 'all' ? 'all' : 'registered';
}

export function consensusAlertChainId(): number {
  const v = Number.parseInt(process.env.CONSENSUS_ALERT_CHAIN_ID || '', 10);
  return Number.isFinite(v) && v > 0 ? v : 50;
}

const shortAddr = (a: string) => (a.length > 14 ? `${a.slice(0, 8)}…${a.slice(-4)}` : a);

// ─────────────────────────────────────────────────────────────
// Missed-seal classification (pure) — shared with the validators API
// ─────────────────────────────────────────────────────────────

export interface MissedSealSummary {
  address: string;
  epochsObserved: number;
  /** Assigned/missed over solo epochs only (network-wide epochs excluded). */
  assigned: number;
  missed: number;
  /** missed / assigned in percent over the window; null when nothing was assigned. */
  ratePct: number | null;
  /** Consecutive most-recent epochs with >= 1 solo miss; network-wide epochs are skipped. */
  streak: number;
  /** Epochs in the window where this masternode missed and the epoch was NOT network-wide. */
  soloMissEpochs: number;
  /** Epochs in the window where this masternode missed and the epoch WAS network-wide. */
  networkWideMissEpochs: number;
}

export interface MissedSealAnalysis {
  summaries: Map<string, MissedSealSummary>;
  /** Epoch -> share (0-100) of masternodes that missed at least one slot. */
  missShareByEpoch: Map<number, number>;
  networkWideEpochs: Set<number>;
  pctThreshold: number;
}

/**
 * Classify epochs and summarise every masternode.
 *
 * sealing_stats keeps missed slots per masternode per epoch, not per slot, so
 * "network-wide" is judged per epoch: when the share of masternodes with at
 * least one missed slot is strictly above `pctThreshold`, the epoch is
 * `network_wide` (a stall or RPC gap, not one operator's fault). Such epochs
 * are excluded from rate and streak and neither extend nor reset a streak.
 */
export function analyzeMissedSeals(rows: SealingRow[], pctThreshold = networkWidePct()): MissedSealAnalysis {
  const byEpoch = new Map<number, SealingRow[]>();
  for (const r of rows) {
    const list = byEpoch.get(r.epoch) ?? [];
    list.push(r);
    byEpoch.set(r.epoch, list);
  }

  const missShareByEpoch = new Map<number, number>();
  const networkWideEpochs = new Set<number>();
  for (const [epoch, list] of byEpoch) {
    const eligible = list.filter((r) => r.assigned > 0);
    if (eligible.length === 0) continue;
    const share = (eligible.filter((r) => r.missed > 0).length / eligible.length) * 100;
    missShareByEpoch.set(epoch, share);
    if (share > pctThreshold) networkWideEpochs.add(epoch);
  }

  const epochsDesc = [...byEpoch.keys()].sort((a, b) => b - a);
  const byAddress = new Map<string, Map<number, SealingRow>>();
  for (const r of rows) {
    const m = byAddress.get(r.address) ?? new Map<number, SealingRow>();
    m.set(r.epoch, r);
    byAddress.set(r.address, m);
  }

  const summaries = new Map<string, MissedSealSummary>();
  for (const [address, perEpoch] of byAddress) {
    let assigned = 0;
    let missed = 0;
    let soloMissEpochs = 0;
    let networkWideMissEpochs = 0;
    for (const [epoch, r] of perEpoch) {
      if (networkWideEpochs.has(epoch)) {
        if (r.missed > 0) networkWideMissEpochs++;
        continue;
      }
      assigned += r.assigned;
      missed += r.missed;
      if (r.missed > 0) soloMissEpochs++;
    }

    // Streak: walk newest -> oldest. A missing row ends the streak (no data is
    // not a clean epoch and not a miss); network-wide epochs are skipped.
    let streak = 0;
    for (const epoch of epochsDesc) {
      if (networkWideEpochs.has(epoch)) continue;
      const r = perEpoch.get(epoch);
      if (!r || r.assigned <= 0) break;
      if (r.missed > 0) streak++;
      else break;
    }

    summaries.set(address, {
      address,
      epochsObserved: perEpoch.size,
      assigned,
      missed,
      ratePct: assigned > 0 ? Math.round((missed / assigned) * 10000) / 100 : null,
      streak,
      soloMissEpochs,
      networkWideMissEpochs,
    });
  }

  return { summaries, missShareByEpoch, networkWideEpochs, pctThreshold };
}

// ─────────────────────────────────────────────────────────────
// Hysteresis helper (pure)
// ─────────────────────────────────────────────────────────────

/**
 * Whether a firing alert must stay firing although its value stopped
 * breaching: the value is still inside the dead band between the threshold and
 * `restore_threshold_value`. `quorum_margin` breaches when headroom is BELOW
 * the threshold, every other type when the value is ABOVE it.
 */
export function holdsInDeadBand(
  conditionType: ConsensusAlertType,
  restoreThreshold: number,
  currentValue: number
): boolean {
  if (conditionType === 'penalty_applied') return false;
  return conditionType === 'quorum_margin' ? currentValue < restoreThreshold : currentValue > restoreThreshold;
}

// ─────────────────────────────────────────────────────────────
// Evaluators
// ─────────────────────────────────────────────────────────────

function unmeasuredEval(m: { reason: string }, what: string): Measured<ConsensusEvaluation> {
  return unmeasured<ConsensusEvaluation>(`${what} is unmeasured: ${m.reason}`);
}

export async function evaluateConsensusRule(
  rule: ConsensusRuleInput,
  inputs: ConsensusInputs,
  opts: { record?: boolean } = {}
): Promise<Measured<ConsensusEvaluation>> {
  const record = opts.record ?? true;
  const threshold = rule.thresholdValue;
  const chainId = inputs.chainId;
  const nowMs = inputs.now().getTime();

  switch (rule.conditionType) {
    case 'penalty_applied': {
      const lookback = Math.max(1, Math.floor(rule.durationMinutes));
      const rows = await inputs.penaltyEvents(lookback);
      if (!rows.measured) return unmeasuredEval(rows, 'penalty_events');
      const byKey = new Map<string, ConsensusCandidate>();
      for (const r of rows.value) {
        const key = `${r.address}:${r.epoch}`;
        if (byKey.has(key)) continue; // one alert per masternode address and epoch
        byKey.set(key, {
          fingerprintKey: key,
          nodeName: `${shortAddr(r.address)} penalized (epoch ${r.epoch})`,
          message: `Masternode ${r.address} was penalized in epoch ${r.epoch} (detected ${r.detectedAt})`,
          value: r.epoch,
        });
      }
      return measuredValue({
        candidates: [...byKey.values()],
        sampled: { lookbackMinutes: lookback, penalizedEvents: rows.value.length },
        currentValues: {},
      });
    }

    case 'round_timeout_rate': {
      const rate = await inputs.timeoutRate(chainId, record);
      if (!rate.measured) return unmeasuredEval(rate, 'round timeout rate');
      const pct = Math.round(rate.value.timeoutRate * 10000) / 100;
      const key = `chain:${chainId}`;
      const breach = pct > threshold;
      return measuredValue({
        candidates: breach
          ? [{
              fingerprintKey: key,
              nodeName: `Chain ${chainId}`,
              message:
                `Chain ${chainId} round timeout rate is ${pct}% (threshold ${threshold}%): ` +
                `${rate.value.roundsElapsed - rate.value.blocksProduced} of ${rate.value.roundsElapsed} rounds ` +
                `produced no block between ${rate.value.sincePrevMeasuredAt} and ${rate.value.measuredAt}`,
              value: pct,
            }]
          : [],
        sampled: { ...rate.value, timeoutRatePct: pct },
        currentValues: { [key]: pct },
      });
    }

    case 'quorum_margin': {
      const info = quorumPanelInfo(chainId);
      if (chainParamSource(chainId) !== 'registry_verified') {
        return unmeasured<ConsensusEvaluation>(
          `quorum threshold for chain ${chainId} is unmeasured: registry constants are ${chainParamSource(chainId)}, not verified`
        );
      }
      const live = await inputs.liveQuorum(chainId);
      if (!live.measured) return unmeasuredEval(live, 'active masternode count');
      const active = live.value.masternodeCount;
      const headroom = active - info.quorum;
      const key = `chain:${chainId}`;
      const breach = headroom < threshold;
      return measuredValue({
        candidates: breach
          ? [{
              fingerprintKey: key,
              nodeName: `Chain ${chainId}`,
              message:
                `Chain ${chainId} quorum headroom is ${headroom} (threshold ${threshold}): ${active} active masternodes ` +
                `against a quorum of ${info.quorum} (registry-verified). Basis: active-masternode count; ` +
                `observed QC signatures are unmeasured`,
              value: headroom,
            }]
          : [],
        sampled: { active, quorum: info.quorum, headroom, observedQuorum: info.observedQuorum },
        currentValues: { [key]: headroom },
      });
    }

    case 'gap_block_streak': {
      const gaps = await inputs.gapBlocks();
      if (!gaps.measured) return unmeasuredEval(gaps, 'gap_blocks');
      const fresh = Math.max(15, Math.floor(rule.durationMinutes));
      const sorted = [...gaps.value].sort((a, b) => b.blockNumber - a.blockNumber);
      let streak = 0;
      const head = sorted[0];
      const headFresh = head != null && nowMs - Date.parse(head.detectedAt) <= fresh * 60_000;
      if (head && headFresh) {
        streak = 1;
        for (let i = 1; i < sorted.length; i++) {
          if (sorted[i - 1]!.blockNumber - sorted[i]!.blockNumber !== 1) break;
          streak++;
        }
      }
      const key = 'gap-streak';
      return measuredValue({
        candidates: streak >= threshold
          ? [{
              fingerprintKey: key,
              nodeName: 'XDPoS gap blocks',
              message: `${streak} consecutive gap blocks ending at block ${head!.blockNumber} (threshold ${threshold})`,
              value: streak,
            }]
          : [],
        sampled: { streak, latestGapBlock: head?.blockNumber ?? null, freshnessMinutes: fresh },
        currentValues: { [key]: streak },
      });
    }

    case 'chain_tip_stale': {
      const seconds = threshold > 0 ? threshold : DEFAULT_CHAIN_TIP_STALE_SECONDS;
      const head = await inputs.chainHead(chainId);
      if (!head.measured) return unmeasuredEval(head, 'reference chain head');
      const age = measureChainTipAge(
        {
          chainId,
          lastBlockNumber: head.value.number,
          lastBlockTs: new Date(head.value.timestampMs).toISOString(),
        },
        nowMs
      );
      if (!age.measured) return unmeasuredEval(age, 'chain tip age');
      const ageSec = Math.round(age.value.ageMs / 1000);
      const key = `chain:${chainId}`;
      return measuredValue({
        candidates: ageSec > seconds
          ? [{
              fingerprintKey: key,
              nodeName: `Chain ${chainId}`,
              message:
                `Chain ${chainId} head #${age.value.blockNumber} is ${formatDurationHuman(age.value.ageMs)} old ` +
                `(threshold ${seconds}s): the network is not producing blocks`,
              value: ageSec,
            }]
          : [],
        sampled: { blockNumber: age.value.blockNumber, blockTs: age.value.blockTs, ageSeconds: ageSec, thresholdSeconds: seconds },
        currentValues: { [key]: ageSec },
      });
    }

    case 'missed_seal_rate':
    case 'missed_seal_streak': {
      const windowEpochs = Math.min(MAX_SEAL_WINDOW_EPOCHS, Math.max(1, Math.floor(rule.durationMinutes)));
      const rows = await inputs.sealingRows(windowEpochs);
      if (!rows.measured) return unmeasuredEval(rows, 'sealing_stats');
      if (rows.value.length === 0) {
        return unmeasured<ConsensusEvaluation>('sealing_stats is unmeasured: no sealing rows computed yet');
      }

      let scoped = rows.value;
      const scope = missedSealScope();
      if (scope === 'registered') {
        const reg = await inputs.registeredAddresses();
        if (!reg.measured) return unmeasuredEval(reg, 'registered node coinbases');
        scoped = rows.value.filter((r) => reg.value.has(r.address));
      }

      // Classify on the WHOLE set (network-wide is a property of the epoch),
      // then restrict reporting to the scope.
      const analysis = analyzeMissedSeals(rows.value);
      const isRate = rule.conditionType === 'missed_seal_rate';
      const candidates: ConsensusCandidate[] = [];
      const currentValues: Record<string, number> = {};
      for (const address of new Set(scoped.map((r) => r.address))) {
        const s = analysis.summaries.get(address);
        if (!s) continue;
        const value = isRate ? s.ratePct : s.streak;
        if (value == null) continue; // nothing assigned: unmeasured for this address, never 0
        currentValues[address] = value;
        const breach = isRate ? value > threshold : value >= threshold;
        if (!breach) continue;
        candidates.push({
          fingerprintKey: address,
          nodeName: shortAddr(address),
          message: isRate
            ? `Masternode ${address} missed ${s.missed} of ${s.assigned} assigned seals (${value}%) over the last ${windowEpochs} epochs ` +
              `(threshold ${threshold}%). Solo-miss epochs: ${s.soloMissEpochs}; network-wide epochs excluded: ${analysis.networkWideEpochs.size}`
            : `Masternode ${address} missed seals in ${value} consecutive epochs (threshold ${threshold}). ` +
              `Solo-miss epochs: ${s.soloMissEpochs}; network-wide epochs skipped: ${analysis.networkWideEpochs.size}`,
          value,
        });
      }

      return measuredValue({
        candidates,
        sampled: {
          scope,
          windowEpochs,
          masternodesEvaluated: Object.keys(currentValues).length,
          networkWideEpochs: [...analysis.networkWideEpochs].sort((a, b) => b - a),
          networkWidePctThreshold: analysis.pctThreshold,
        },
        currentValues,
      });
    }
  }
}

// ─────────────────────────────────────────────────────────────
// Default (I/O) inputs
// ─────────────────────────────────────────────────────────────

const PREV_SAMPLE_TTL_SECONDS = 600;

function isMissingRelation(err: any): boolean {
  return err?.code === '42P01' || /does not exist/.test(String(err?.message ?? ''));
}

function parseHexNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string') return null;
  const n = v.startsWith('0x') ? Number.parseInt(v, 16) : Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

/** Real inputs: the only part of this module that touches the DB, RPC or cache. */
export const defaultConsensusInputs: ConsensusInputs = {
  get chainId() {
    return consensusAlertChainId();
  },
  now: () => new Date(),

  async penaltyEvents(sinceMinutes) {
    try {
      const rows = await queryAll<{ address: string; epoch: number; detected_at: string }>(
        `SELECT address, epoch, detected_at
           FROM skynet.penalty_events
          WHERE event_type = 'penalized'
            AND detected_at >= NOW() - ($1 || ' minutes')::interval
          ORDER BY detected_at DESC`,
        [String(sinceMinutes)]
      );
      return measuredValue(
        rows.map((r) => ({ address: r.address.toLowerCase(), epoch: Number(r.epoch), detectedAt: new Date(r.detected_at).toISOString() }))
      );
    } catch (err: any) {
      if (isMissingRelation(err)) return unmeasured('skynet.penalty_events is not migrated (migration 105)');
      throw err;
    }
  },

  async timeoutRate(chainId, record) {
    const call = await callXdposRpc(chainId, 'XDPoS_getV2BlockByNumber', ['latest']);
    if (!call.ok) return unmeasured(call.reason);
    const block = v2BlockFromRpcResult(chainId, call.result as any);
    if (!block.measured) return unmeasured(block.reason);

    // Own key: the xdpos-panel route keeps its own previous sample.
    const key = `consensus-alert-v2block-prev:${chainId}`;
    const prev = memGet<V2BlockSample>(key);
    const curr: V2BlockSample = {
      round: block.value.round,
      number: block.value.number,
      measuredAt: block.value.measuredAt,
    };
    if (record) memSet(key, curr, PREV_SAMPLE_TTL_SECONDS);
    if (!prev) {
      return unmeasured(
        `no previous XDPoS_getV2BlockByNumber sample for chain ${chainId} yet; a timeout rate needs two samples taken over time`
      );
    }
    return deriveTimeoutRate(chainId, prev, curr);
  },

  async liveQuorum(chainId) {
    const call = await callXdposRpc(chainId, 'XDPoS_getMasternodesByNumber', ['latest']);
    if (!call.ok) return unmeasured(call.reason);
    return liveQuorumFromRpcResult(chainId, call.result as any);
  },

  async gapBlocks() {
    try {
      const ever = await queryAll<{ has: boolean }>(`SELECT EXISTS (SELECT 1 FROM skynet.gap_blocks) AS has`);
      if (!ever[0]?.has) {
        return unmeasured('skynet.gap_blocks has never recorded a row (no writer has populated it)');
      }
      const rows = await queryAll<{ block_number: string; detected_at: string }>(
        `SELECT block_number, detected_at FROM skynet.gap_blocks ORDER BY block_number DESC LIMIT 500`
      );
      return measuredValue(rows.map((r) => ({ blockNumber: Number(r.block_number), detectedAt: new Date(r.detected_at).toISOString() })));
    } catch (err: any) {
      if (isMissingRelation(err)) return unmeasured('skynet.gap_blocks does not exist');
      throw err;
    }
  },

  async chainHead(chainId) {
    const call = await callXdposRpc(chainId, 'eth_getBlockByNumber', ['latest', false]);
    if (!call.ok) return unmeasured(call.reason);
    const b = call.result as { number?: unknown; timestamp?: unknown } | null;
    const number = parseHexNumber(b?.number);
    const ts = parseHexNumber(b?.timestamp);
    if (number == null || ts == null || ts <= 0) {
      return unmeasured(`chain ${chainId}'s latest block response had no usable number/timestamp`);
    }
    return measuredValue({ chainId, number, timestampMs: ts * 1000 });
  },

  async sealingRows(epochs) {
    try {
      const res = await recentSealingRows((sql, params) => query(sql, params), epochs);
      return measuredValue(
        res.rows.map((r: SealingStatRow) => ({
          epoch: Number(r.epoch),
          address: String(r.masternode).toLowerCase(),
          assigned: Number(r.assigned_slots),
          missed: Number(r.missed_slots),
        }))
      );
    } catch (err: any) {
      if (isMissingRelation(err)) return unmeasured('skynet.sealing_stats is not migrated (migration 106)');
      throw err;
    }
  },

  async registeredAddresses() {
    const res = await registeredCoinbases((sql, params) => query(sql, params));
    const set = new Set<string>();
    for (const r of res.rows) {
      const a = String(r.coinbase).toLowerCase().replace(/^xdc/, '0x');
      if (/^0x[0-9a-f]{40}$/.test(a)) set.add(a);
    }
    if (set.size === 0) return unmeasured('no active registered node reports a coinbase address');
    return measuredValue(set);
  },
};

/**
 * Publish per-masternode streak and solo-miss gauges for Prometheus (#1169).
 * Uses the same analysis as the alert rules. Does nothing when sealing_stats is
 * unmeasured, so a gap never exports a fabricated 0.
 */
export async function refreshMissedSealGauges(
  inputs: Pick<ConsensusInputs, 'sealingRows'> = defaultConsensusInputs,
  windowEpochs = 10
): Promise<number> {
  const rows = await inputs.sealingRows(windowEpochs);
  if (!rows.measured || rows.value.length === 0) return 0;
  const { summaries } = analyzeMissedSeals(rows.value);
  setMissedSealGauges([...summaries.values()]);
  return summaries.size;
}

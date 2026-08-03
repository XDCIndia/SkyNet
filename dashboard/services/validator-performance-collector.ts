/**
 * Validator Performance Collector — Issue #1074 (Approach B)
 *
 * Populates the XDPoS 2.0 consensus-metric tables that the scorecard and
 * war-room UI read from:
 *   - skynet.validator_performance
 *   - skynet.consensus_health
 *   - skynet.gap_blocks   (best-effort, derived from observed blocks)
 *   - skynet.qc_metrics   (placeholder — needs vote/QC telemetry)
 *
 * Data sources:
 *   - Masternode set per epoch: RPC XDPoS_getMasternodesByNumber
 *   - Observed blocks / sealing stats: lib/sealing-accountability.ts
 *
 * The collector runs at epoch granularity. By default it scores the *previous*
 * epoch (the most recently completed one), so every slot should ideally be
 * observable. It is idempotent — repeated calls for the same epoch upsert the
 * same rows.
 */

import { query, queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { getRpcUrl } from '@/lib/rpc';
import {
  EPOCH_LENGTH,
  getEpochStartBlock,
  getEpochEndBlock,
  fetchMasternodeSet,
  fetchObservedBlocks,
  computeSealingAccountability,
  type ObservedBlock,
} from '@/lib/sealing-accountability';

export const VALIDATOR_PERFORMANCE_NETWORK = 'mainnet';

/** Raw block shape from eth_getBlockByNumber(fullTx=false). */
interface RpcBlock {
  number: string;
  hash: string;
  timestamp: string;
  miner?: string;
  extraData?: string;
}

/** Latest block height from RPC. */
async function fetchLatestBlock(network?: string): Promise<number> {
  const rpcUrl = getRpcUrl(network);
  const result = (await rpcCall(rpcUrl, 'eth_getBlockByNumber', ['latest', false])) as RpcBlock;
  if (!result || !result.number) {
    throw new Error('RPC returned no latest block');
  }
  return parseInt(result.number, 16);
}

async function rpcCall(rpcUrl: string, method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`RPC error: ${response.status}`);
  }
  const data = (await response.json()) as { error?: { message: string }; result?: unknown };
  if (data.error) {
    throw new Error(`RPC error: ${data.error.message}`);
  }
  return data.result;
}

/** Determine the most recently completed epoch. */
export function previousCompletedEpoch(latestBlock: number): number {
  const currentEpoch = Math.floor(latestBlock / EPOCH_LENGTH);
  // If we are very early in the current epoch, the previous one may still be
  // settling; still prefer it because it is complete.
  return Math.max(0, currentEpoch - 1);
}

/** Build per-slot assignments for the epoch so missed slots can be enumerated. */
export function buildSlotAssignments(
  epoch: number,
  masternodes: string[]
): { blockNumber: number; expectedProducer: string }[] {
  const start = getEpochStartBlock(epoch);
  const assignments: { blockNumber: number; expectedProducer: string }[] = [];
  const n = masternodes.length;
  if (n === 0) return assignments;
  for (let slot = 0; slot < EPOCH_LENGTH; slot++) {
    assignments.push({
      blockNumber: start + slot,
      expectedProducer: masternodes[slot % n] ?? masternodes[0] ?? '',
    });
  }
  return assignments;
}

/** Best-effort gap_blocks rows from rotation vs observed blocks. */
export function deriveGapBlocks(
  epoch: number,
  masternodes: string[],
  observed: ObservedBlock[]
): { blockNumber: number; roundNumber: number; expectedProducer: string; actualProducer?: string }[] {
  const observedByNumber = new Map(observed.map((b) => [b.blockNumber, b.miner]));
  const assignments = buildSlotAssignments(epoch, masternodes);
  const gaps: { blockNumber: number; roundNumber: number; expectedProducer: string; actualProducer?: string }[] = [];

  let slot = 0;
  for (const assignment of assignments) {
    const { blockNumber, expectedProducer } = assignment;
    if (!expectedProducer) continue;
    const actual = observedByNumber.get(blockNumber);
    if (actual === undefined) {
      // Block not observed in stats_blocks — treat as missed turn only when
      // the epoch is historical and we should have seen it.
      gaps.push({ blockNumber, roundNumber: slot, expectedProducer });
    } else if (actual.toLowerCase() !== expectedProducer.toLowerCase()) {
      // Wrong producer (fork / late / rotation edge case)
      gaps.push({ blockNumber, roundNumber: slot, expectedProducer, actualProducer: actual });
    }
    slot++;
  }
  return gaps;
}

interface ValidatorMetric {
  address: string;
  epoch: number;
  blocksProduced: number;
  blocksExpected: number;
  blockProductionRate: number;
  missedBlocks: number;
  uptimePercent: number;
  overallScore: number;
}

/** Derive validator_performance rows from sealing accountability. */
export function deriveValidatorMetrics(
  epoch: number,
  sealing: Awaited<ReturnType<typeof computeSealingAccountability>>
): ValidatorMetric[] {
  return sealing.masternodes.map((m) => {
    const rate = m.sealRate ?? 0;
    // #1074: only block-production is measured here. vote/QC remain null in the
    // DB and are surfaced as 'unmeasured' by the scorecard service.
    const overallScore = Math.round(rate);
    return {
      address: m.address,
      epoch,
      blocksProduced: m.sealedSlots,
      blocksExpected: m.assignedSlots,
      blockProductionRate: rate,
      missedBlocks: m.missedSlots,
      uptimePercent: rate,
      overallScore,
    };
  });
}

/** Persist validator_performance rows for an epoch. */
export async function persistValidatorPerformance(
  metrics: ValidatorMetric[]
): Promise<void> {
  for (const m of metrics) {
    await query(
      `INSERT INTO skynet.validator_performance
         (address, epoch_number, uptime_percent, blocks_produced, blocks_expected,
          block_production_rate, votes_participated, votes_expected, vote_participation_percent,
          qc_contributions, qc_contribution_percent, missed_blocks, gap_blocks_created,
          overall_score, calculated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 0, 0, NULL, 0, NULL, $7, 0, $8, NOW())
       ON CONFLICT (address, epoch_number) DO UPDATE SET
         uptime_percent = EXCLUDED.uptime_percent,
         blocks_produced = EXCLUDED.blocks_produced,
         blocks_expected = EXCLUDED.blocks_expected,
         block_production_rate = EXCLUDED.block_production_rate,
         missed_blocks = EXCLUDED.missed_blocks,
         overall_score = EXCLUDED.overall_score,
         calculated_at = NOW()`,
      [
        m.address,
        m.epoch,
        m.uptimePercent,
        m.blocksProduced,
        m.blocksExpected,
        m.blockProductionRate,
        m.missedBlocks,
        m.overallScore,
      ]
    );
  }
}

/** Persist a consensus_health snapshot for the epoch. */
export async function persistConsensusHealth(
  epoch: number,
  metrics: ValidatorMetric[],
  latestBlock?: number
): Promise<void> {
  if (metrics.length === 0) return;

  const total = metrics.length;
  const active = metrics.filter((m) => m.blockProductionRate > 0).length;
  const avgSealRate =
    metrics.reduce((sum, m) => sum + m.blockProductionRate, 0) / (total || 1);
  const overall = Math.round(avgSealRate);

  await query(
    `INSERT INTO skynet.consensus_health
       (health_score, participation_percent, qc_validity_percent, gap_rate_percent,
        active_validators, total_validators, epoch_number, block_number, details, calculated_at)
     VALUES ($1, $2, NULL, NULL, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT DO NOTHING`,
    [
      overall,
      Math.round(avgSealRate),
      active,
      total,
      epoch,
      latestBlock ?? getEpochEndBlock(epoch),
      JSON.stringify({ source: 'validator-performance-collector', measuredComponents: ['participation'] }),
    ]
  );
}

/** Persist best-effort gap_blocks rows for missed turns in the epoch. */
export async function persistGapBlocks(
  epoch: number,
  gaps: { blockNumber: number; roundNumber: number; expectedProducer: string; actualProducer?: string }[]
): Promise<void> {
  for (const g of gaps) {
    await query(
      `INSERT INTO skynet.gap_blocks
         (block_number, epoch_number, round_number, expected_producer, actual_producer,
          gap_type, detected_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (block_number) DO UPDATE SET
         expected_producer = EXCLUDED.expected_producer,
         actual_producer = EXCLUDED.actual_producer,
         gap_type = EXCLUDED.gap_type,
         detected_at = NOW()`,
      [
        g.blockNumber,
        epoch,
        g.roundNumber,
        g.expectedProducer,
        g.actualProducer ?? null,
        g.actualProducer && g.actualProducer.toLowerCase() !== g.expectedProducer.toLowerCase()
          ? 'late_block'
          : 'missed_turn',
      ]
    );
  }
}

/** Placeholder for qc_metrics population (#1074 follow-up). */
export async function collectQcMetrics(_epoch: number, _network?: string): Promise<void> {
  // Real QC/vote telemetry requires parsing block headers / ethstats messages for
  // vote messages and quorum certificates. Once that telemetry lands in
  // node_metrics (qc_valid, qc_signatures, vote_participation_percent) or a
  // dedicated vote stream, this function can aggregate it into skynet.qc_metrics.
  logger.info('[ValidatorPerformanceCollector] QC metrics collection not yet implemented');
}

interface CollectorResult {
  epoch: number;
  validatorRows: number;
  gapRows: number;
  consensusHealth: boolean;
}

/**
 * Collect and persist validator performance for a single epoch.
 * Idempotent — repeated calls upsert the same rows.
 */
export async function collectEpochPerformance(
  epoch: number,
  network?: string
): Promise<CollectorResult> {
  const masternodes = await fetchMasternodeSet(epoch, network);
  if (masternodes.length === 0) {
    throw new Error(`No masternode set returned by RPC for epoch ${epoch}`);
  }

  const observed = await fetchObservedBlocks(epoch);

  // Use the shared sealing accountability computation to get per-masternode
  // assigned/sealed/missed counts.
  const sealing = computeSealingAccountability(epoch, masternodes, observed);
  if (sealing.status !== 'ok') {
    throw new Error(`Sealing accountability unavailable for epoch ${epoch}: ${sealing.error ?? sealing.status}`);
  }

  const metrics = deriveValidatorMetrics(epoch, sealing);
  const gaps = deriveGapBlocks(epoch, masternodes, observed);

  await persistValidatorPerformance(metrics);
  await persistGapBlocks(epoch, gaps);
  await persistConsensusHealth(epoch, metrics);
  await collectQcMetrics(epoch, network);

  return {
    epoch,
    validatorRows: metrics.length,
    gapRows: gaps.length,
    consensusHealth: true,
  };
}

/**
 * Main entry point: collect the most recently completed epoch.
 */
export async function collectLatestEpochPerformance(network?: string): Promise<CollectorResult> {
  const latest = await fetchLatestBlock(network);
  const epoch = previousCompletedEpoch(latest);
  logger.info('[ValidatorPerformanceCollector] Collecting epoch', { epoch, latestBlock: latest });
  return collectEpochPerformance(epoch, network);
}

/**
 * Backfill a range of epochs. Useful for catching up after deployment.
 */
export async function backfillEpochPerformance(
  fromEpoch: number,
  toEpoch: number,
  network?: string
): Promise<CollectorResult[]> {
  const results: CollectorResult[] = [];
  for (let epoch = fromEpoch; epoch <= toEpoch; epoch++) {
    try {
      results.push(await collectEpochPerformance(epoch, network));
    } catch (error) {
      logger.error('[ValidatorPerformanceCollector] Backfill failed for epoch', {
        epoch,
        error: (error as Error).message,
      });
    }
  }
  return results;
}

/**
 * Consensus War Room — consolidated aggregator
 *
 * One call returns everything the /war-room operator view needs:
 * epoch timeline, QC stats + vote matrix, validator readiness,
 * gap blocks, consensus health, and fork status.
 *
 * Data sources (all existing):
 *   skynet.node_metrics          — latest block, consensus columns, vote participation
 *   skynet.qc_metrics            — per-block QC validity + validators_signed
 *   skynet.validator_performance — per-epoch validator scores
 *   skynet.masternode_snapshots  — current-epoch masternode set
 *   skynet.gap_blocks            — missed turns
 *   skynet.consensus_health      — historical health scores (trend)
 *   skynet.incidents             — fork_detected incidents
 *
 * #835: node_metrics.consensus_epoch is vestigial — NULL in all 4.7M+ rows
 * because no agent computes or sends it. getEpochState() below already
 * never depended on it (currentEpoch is derived from block height /
 * EPOCH_LENGTH, always real). getConsensusSnapshot()'s `row.consensus_epoch
 * ?? Math.floor(block / EPOCH_LENGTH)` fallback was already correct for the
 * same reason and needed no change. getHealthState()'s participation query,
 * however, filtered node_metrics by `consensus_epoch = $1` — always zero
 * rows given the always-NULL column. That filter has been removed, but
 * participationPercent still reads 0 in practice: node_metrics.
 * vote_participation_percent and block_producer are themselves never
 * written by anything in the repo either (a separate, wider gap than #835 —
 * flagged, not fixed, here).
 */
import { queryOne, queryAll } from '@/lib/db';
import { toXdcAddress } from '@/lib/ui-utils';

const EPOCH_LENGTH = 900;
const GAP_START = 450;
const GAP_END = 454;
const QUORUM_THRESHOLD = 73;
const QC_RECENT_BLOCKS = 15;
const VALIDATOR_LIMIT = 15;
const GAP_RECENT_LIMIT = 10;

export interface WarRoomEpoch {
  currentEpoch: number;
  currentBlock: number;
  blocksInEpoch: number;
  blocksRemaining: number;
  progressPercent: number;
  epochStartBlock: number;
  epochEndBlock: number;
  avgBlockTimeSec: number;
  secondsToNextEpoch: number;
  nextEpochStartTime: string;
  isGapPeriod: boolean;
  isApproachingBoundary: boolean;
  gapStartBlock: number;
  gapEndBlock: number;
}

export interface WarRoomQc {
  latestBlock: number | null;
  latestValid: boolean | null;
  signatureCount: number;
  thresholdRequired: number;
  quorumPercent: number;
  avgTimeToQcMs: number;
  qcRatePercent: number;
  recentBlocks: {
    blockNumber: number;
    valid: boolean;
    signatures: number;
    timeToQcMs: number;
    validatorsSigned: string[];
  }[];
}

export interface WarRoomValidator {
  address: string;
  xdcAddress: string;
  status: string;
  overallScore: number;
  uptimePercent: number | null;
  voteParticipationPercent: number | null;
  qcContributionPercent: number | null;
  missedBlocks: number;
  scorecardUrl: string;
}

export interface WarRoomReadiness {
  total: number;
  active: number;
  standby: number;
  penalized: number;
  readinessPercent: number;
  topValidators: WarRoomValidator[];
}

export interface WarRoomGaps {
  count24h: number;
  gapRatePercent: number;
  recent: {
    blockNumber: number;
    epochNumber: number | null;
    expectedProducer: string;
    expectedProducerXdc: string;
    gapType: string;
    detectedAt: string;
  }[];
  topOffenders: { address: string; xdcAddress: string; missedCount: number }[];
}

export interface WarRoomHealth {
  overallScore: number;
  status: 'green' | 'yellow' | 'red';
  participationPercent: number;
  qcValidityPercent: number;
  gapRatePercent: number;
  trend: { direction: 'improving' | 'stable' | 'declining'; change: number };
  history: { timestamp: string; score: number }[];
}

export interface WarRoomFork {
  activeForks: number;
  recentForkIncidents: {
    id: string;
    title: string;
    severity: string;
    detectedAt: string;
    status: string;
  }[];
}

export interface WarRoomState {
  epoch: WarRoomEpoch;
  qc: WarRoomQc;
  readiness: WarRoomReadiness;
  gaps: WarRoomGaps;
  health: WarRoomHealth;
  fork: WarRoomFork;
  dataAvailability: {
    qcMetrics: boolean;
    validatorPerformance: boolean;
    gapBlocks: boolean;
    consensusHealth: boolean;
  };
  generatedAt: string;
}

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const clamp = (v: number, min = 0, max = 100) => Math.min(max, Math.max(min, v));

async function getEpochState(): Promise<WarRoomEpoch | null> {
  // Network head = highest block reported by any node in the last 2 minutes.
  // (A single "latest row" can be a syncing/straggler node far behind the head.)
  const rows = await queryAll<{
    block_height: string;
    collected_at: string;
    prev_height: string | null;
    prev_time: string | null;
  }>(
    `WITH head AS (
       SELECT MAX(block_height) AS block_height
       FROM skynet.node_metrics
       WHERE block_height IS NOT NULL
         AND collected_at > NOW() - INTERVAL '2 minutes'
     )
     SELECT h.block_height, m.collected_at,
       LAG(m.block_height) OVER (ORDER BY m.collected_at) AS prev_height,
       LAG(m.collected_at) OVER (ORDER BY m.collected_at) AS prev_time
     FROM head h
     JOIN LATERAL (
       SELECT block_height, collected_at
       FROM skynet.node_metrics
       WHERE block_height = h.block_height
       ORDER BY collected_at DESC
       LIMIT 10
     ) m ON true
     ORDER BY m.collected_at DESC`
  );
  if (rows.length === 0) return null;

  const latest = rows[0];
  if (!latest) return null;
  const currentBlock = Number(latest.block_height);
  const currentEpoch = Math.floor(currentBlock / EPOCH_LENGTH);
  const epochStartBlock = currentEpoch * EPOCH_LENGTH;
  const blocksInEpoch = currentBlock - epochStartBlock;
  const blocksRemaining = EPOCH_LENGTH - blocksInEpoch;

  let totalBlockTime = 0;
  let samples = 0;
  for (let i = 0; i < rows.length - 1; i++) {
    const row = rows[i];
    if (row?.prev_height && row.prev_time) {
      const blocksDiff = Number(row.block_height) - Number(row.prev_height);
      const timeDiff = new Date(row.collected_at).getTime() - new Date(row.prev_time).getTime();
      if (blocksDiff > 0 && timeDiff > 0) {
        totalBlockTime += timeDiff / blocksDiff / 1000;
        samples++;
      }
    }
  }
  const avgBlockTimeSec = samples > 0 ? totalBlockTime / samples : 2.0;
  const secondsToNextEpoch = blocksRemaining * avgBlockTimeSec;

  return {
    currentEpoch,
    currentBlock,
    blocksInEpoch,
    blocksRemaining,
    progressPercent: Math.round((blocksInEpoch / EPOCH_LENGTH) * 10000) / 100,
    epochStartBlock,
    epochEndBlock: epochStartBlock + EPOCH_LENGTH - 1,
    avgBlockTimeSec: Math.round(avgBlockTimeSec * 1000) / 1000,
    secondsToNextEpoch: Math.round(secondsToNextEpoch),
    nextEpochStartTime: new Date(Date.now() + secondsToNextEpoch * 1000).toISOString(),
    isGapPeriod: blocksInEpoch >= GAP_START && blocksInEpoch <= GAP_END,
    isApproachingBoundary: blocksRemaining <= 50,
    gapStartBlock: epochStartBlock + GAP_START,
    gapEndBlock: epochStartBlock + GAP_END,
  };
}

async function getQcState(): Promise<{ qc: WarRoomQc; available: boolean }> {
  const recent = await queryAll<{
    block_number: string;
    qc_valid: boolean;
    signature_count: number;
    threshold_required: number;
    time_to_qc_ms: number | null;
    validators_signed: string[] | null;
  }>(
    `SELECT block_number, qc_valid, signature_count, threshold_required, time_to_qc_ms, validators_signed
     FROM skynet.qc_metrics
     ORDER BY block_number DESC
     LIMIT $1`,
    [QC_RECENT_BLOCKS]
  );

  const avg = await queryOne<{ avg_t: string | null; valid_count: string; total_count: string }>(
    `SELECT AVG(time_to_qc_ms) AS avg_t,
       COUNT(*) FILTER (WHERE qc_valid = true) AS valid_count,
       COUNT(*) AS total_count
     FROM skynet.qc_metrics
     WHERE collected_at > NOW() - INTERVAL '1 hour'`
  );

  if (recent.length > 0) {
    const latest = recent[0];
    if (!latest) throw new Error('unreachable');
    const threshold = latest.threshold_required || QUORUM_THRESHOLD;
    return {
      available: true,
      qc: {
        latestBlock: Number(latest.block_number),
        latestValid: latest.qc_valid,
        signatureCount: latest.signature_count,
        thresholdRequired: threshold,
        quorumPercent: Math.round((latest.signature_count / threshold) * 100),
        avgTimeToQcMs: Math.round(num(avg?.avg_t)),
        qcRatePercent:
          num(avg?.total_count) > 0
            ? Math.round((num(avg?.valid_count) / num(avg?.total_count)) * 100)
            : 0,
        recentBlocks: recent.map((r) => ({
          blockNumber: Number(r.block_number),
          valid: r.qc_valid,
          signatures: r.signature_count,
          timeToQcMs: r.time_to_qc_ms ?? 0,
          validatorsSigned: (r.validators_signed || []).map((a) => a.toLowerCase()),
        })),
      },
    };
  }

  // Fallback: consensus columns on node_metrics
  const fallback = await queryOne<{
    block_height: string;
    qc_valid: boolean | null;
    qc_signatures: number | null;
    qc_threshold: number | null;
  }>(
    `SELECT block_height, qc_valid, qc_signatures, qc_threshold
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL AND qc_valid IS NOT NULL
     ORDER BY collected_at DESC
     LIMIT 1`
  );

  const threshold = fallback?.qc_threshold || QUORUM_THRESHOLD;
  return {
    available: fallback !== null,
    qc: {
      latestBlock: fallback ? Number(fallback.block_height) : null,
      latestValid: fallback?.qc_valid ?? null,
      signatureCount: fallback?.qc_signatures ?? 0,
      thresholdRequired: threshold,
      quorumPercent: fallback?.qc_signatures
        ? Math.round((fallback.qc_signatures / threshold) * 100)
        : 0,
      avgTimeToQcMs: 0,
      qcRatePercent: 0,
      recentBlocks: [],
    },
  };
}

async function getReadiness(currentEpoch: number): Promise<WarRoomReadiness> {
  const counts = await queryOne<{
    total: string;
    active: string;
    standby: string;
    penalized: string;
  }>(
    `SELECT
       COUNT(*) AS total,
       COUNT(*) FILTER (WHERE status = 'active') AS active,
       COUNT(*) FILTER (WHERE status = 'standby') AS standby,
       COUNT(*) FILTER (WHERE status = 'penalized') AS penalized
     FROM (
       SELECT DISTINCT ON (address) address, status
       FROM skynet.masternode_snapshots
       WHERE epoch = $1
       ORDER BY address, collected_at DESC
     ) current_set`,
    [currentEpoch]
  );

  const validators = await queryAll<{
    address: string;
    status: string;
    overall_score: number | null;
    uptime_percent: number | null;
    vote_participation_percent: number | null;
    qc_contribution_percent: number | null;
    missed_blocks: number | null;
  }>(
    `SELECT DISTINCT ON (vp.address)
       vp.address,
       COALESCE(ms.status, 'unknown') AS status,
       vp.overall_score,
       vp.uptime_percent,
       vp.vote_participation_percent,
       vp.qc_contribution_percent,
       vp.missed_blocks
     FROM skynet.validator_performance vp
     LEFT JOIN (
       SELECT DISTINCT ON (address) address, status
       FROM skynet.masternode_snapshots
       WHERE epoch = $1
       ORDER BY address, collected_at DESC
     ) ms ON LOWER(ms.address) = LOWER(vp.address)
     WHERE vp.epoch_number = $1
     ORDER BY vp.address, vp.calculated_at DESC
     LIMIT $2`,
    [currentEpoch, VALIDATOR_LIMIT * 4]
  );

  const topValidators: WarRoomValidator[] = validators
    .sort((a, b) => num(b.overall_score) - num(a.overall_score))
    .slice(0, VALIDATOR_LIMIT)
    .map((v) => {
      const addr = v.address.toLowerCase();
      return {
        address: addr,
        xdcAddress: toXdcAddress(addr),
        status: v.status,
        overallScore: num(v.overall_score),
        uptimePercent: v.uptime_percent === null ? null : Math.round(num(v.uptime_percent) * 100) / 100,
        voteParticipationPercent:
          v.vote_participation_percent === null ? null : Math.round(num(v.vote_participation_percent) * 100) / 100,
        qcContributionPercent:
          v.qc_contribution_percent === null ? null : Math.round(num(v.qc_contribution_percent) * 100) / 100,
        missedBlocks: num(v.missed_blocks),
        scorecardUrl: `/validator/${addr}/scorecard`,
      };
    });

  const total = num(counts?.total);
  const active = num(counts?.active);

  return {
    total,
    active,
    standby: num(counts?.standby),
    penalized: num(counts?.penalized),
    readinessPercent: total > 0 ? Math.round((active / total) * 100) : 0,
    topValidators,
  };
}

async function getGapState(): Promise<{ gaps: WarRoomGaps; available: boolean }> {
  const countRow = await queryOne<{ total: string }>(
    `SELECT COUNT(*) AS total FROM skynet.gap_blocks WHERE detected_at > NOW() - INTERVAL '24 hours'`
  );
  const blocksRow = await queryOne<{ total: string }>(
    `SELECT COUNT(DISTINCT block_height) AS total
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL AND collected_at > NOW() - INTERVAL '24 hours'`
  );

  const recent = await queryAll<{
    block_number: string;
    epoch_number: number | null;
    expected_producer: string;
    gap_type: string;
    detected_at: string;
  }>(
    `SELECT block_number, epoch_number, expected_producer, gap_type, detected_at
     FROM skynet.gap_blocks
     ORDER BY block_number DESC
     LIMIT $1`,
    [GAP_RECENT_LIMIT]
  );

  const offenders = await queryAll<{ expected_producer: string; missed_count: string }>(
    `SELECT expected_producer, COUNT(*) AS missed_count
     FROM skynet.gap_blocks
     WHERE detected_at > NOW() - INTERVAL '24 hours'
     GROUP BY expected_producer
     ORDER BY missed_count DESC
     LIMIT 10`
  );

  const count24h = num(countRow?.total);
  const totalBlocks = Math.max(1, num(blocksRow?.total));
  const available = count24h > 0 || recent.length > 0;

  return {
    available,
    gaps: {
      count24h,
      gapRatePercent: Math.round((count24h / totalBlocks) * 10000) / 100,
      recent: recent.map((r) => ({
        blockNumber: Number(r.block_number),
        epochNumber: r.epoch_number,
        expectedProducer: r.expected_producer,
        expectedProducerXdc: toXdcAddress(r.expected_producer),
        gapType: r.gap_type,
        detectedAt: r.detected_at,
      })),
      topOffenders: offenders.map((o) => ({
        address: o.expected_producer,
        xdcAddress: toXdcAddress(o.expected_producer),
        missedCount: num(o.missed_count),
      })),
    },
  };
}

async function getHealthState(): Promise<{ health: WarRoomHealth; available: boolean }> {
  // #835: this used to filter `WHERE consensus_epoch = $1` against
  // node_metrics — always zero rows, since that column is NULL in every
  // row (see the module doc comment above). The 1-hour recency window
  // already scopes this to "the current epoch" well enough (an XDPoS epoch
  // is ~30 minutes), so the dead epoch filter is simply dropped rather than
  // repointed at a substitute. Note this still yields 0% in practice today:
  // vote_participation_percent/block_producer have no writer anywhere in
  // the repo either — a separate, wider gap, flagged but not fixed here.
  const participation = await queryOne<{ avg_p: string | null }>(
    `SELECT AVG(vote_participation_percent) AS avg_p
     FROM skynet.node_metrics
     WHERE collected_at > NOW() - INTERVAL '1 hour'
       AND block_producer IS NOT NULL`
  );

  const qc = await queryOne<{ valid: string; total: string }>(
    `SELECT
       COUNT(*) FILTER (WHERE qc_valid = true) AS valid,
       COUNT(*) AS total
     FROM skynet.qc_metrics
     WHERE collected_at > NOW() - INTERVAL '1 hour'`
  );

  const gaps = await queryOne<{ count: string }>(
    `SELECT COUNT(*) AS count FROM skynet.gap_blocks WHERE detected_at > NOW() - INTERVAL '1 hour'`
  );
  const blocks = await queryOne<{ total: string }>(
    `SELECT COUNT(DISTINCT block_height) AS total
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL AND collected_at > NOW() - INTERVAL '1 hour'`
  );

  const participationPercent = clamp(num(participation?.avg_p));
  const qcValidityPercent = num(qc?.total) > 0 ? (num(qc?.valid) / num(qc?.total)) * 100 : 0;
  const gapRatePercent = (num(gaps?.count) / Math.max(1, num(blocks?.total))) * 100;

  const overallScore = Math.round(
    0.4 * participationPercent + 0.3 * clamp(qcValidityPercent) + 0.3 * Math.max(0, 100 - gapRatePercent * 10)
  );

  const history = await queryAll<{ timestamp: string; score: number }>(
    `SELECT calculated_at AS timestamp, health_score AS score
     FROM skynet.consensus_health
     WHERE calculated_at > NOW() - INTERVAL '24 hours'
     ORDER BY calculated_at ASC
     LIMIT 100`
  );

  let trend: WarRoomHealth['trend'] = { direction: 'stable', change: 0 };
  const first = history[0];
  const last = history[history.length - 1];
  if (first && last && history.length >= 2) {
    const change = num(last.score) - num(first.score);
    trend = {
      direction: change > 5 ? 'improving' : change < -5 ? 'declining' : 'stable',
      change: Math.round(change),
    };
  }

  return {
    available: history.length > 0 || participationPercent > 0 || num(qc?.total) > 0,
    health: {
      overallScore,
      status: overallScore >= 80 ? 'green' : overallScore >= 50 ? 'yellow' : 'red',
      participationPercent: Math.round(participationPercent * 100) / 100,
      qcValidityPercent: Math.round(qcValidityPercent * 100) / 100,
      gapRatePercent: Math.round(gapRatePercent * 1000) / 1000,
      trend,
      history: history.map((h) => ({ timestamp: h.timestamp, score: num(h.score) })),
    },
  };
}

async function getForkState(): Promise<WarRoomFork> {
  const incidents = await queryAll<{
    id: string;
    title: string;
    severity: string;
    detected_at: string;
    status: string;
  }>(
    `SELECT id, title, severity, detected_at, status
     FROM skynet.incidents
     WHERE type = 'fork_detected'
     ORDER BY detected_at DESC
     LIMIT 5`
  );

  return {
    activeForks: incidents.filter((i) => i.status === 'active').length,
    recentForkIncidents: incidents.map((i) => ({
      id: i.id,
      title: i.title,
      severity: i.severity,
      detectedAt: i.detected_at,
      status: i.status,
    })),
  };
}

/** Lightweight snapshot for the WebSocket 2s loop — block/epoch/QC only. */
export async function getConsensusSnapshot(): Promise<{
  blockNumber: number | null;
  epoch: number | null;
  blocksInEpoch: number | null;
  qcValid: boolean | null;
  qcSignatures: number | null;
  voteParticipationPercent: number | null;
  gapBlockDetected: boolean;
}> {
  const row = await queryOne<{
    block_height: string | null;
    consensus_epoch: number | null;
    qc_valid: boolean | null;
    qc_signatures: number | null;
    vote_participation_percent: number | null;
    gap_block_detected: boolean | null;
  }>(
    `SELECT block_height, consensus_epoch, qc_valid, qc_signatures,
            vote_participation_percent, gap_block_detected
     FROM skynet.node_metrics
     WHERE block_height = (
       SELECT MAX(block_height) FROM skynet.node_metrics
       WHERE block_height IS NOT NULL AND collected_at > NOW() - INTERVAL '2 minutes'
     )
     ORDER BY collected_at DESC
     LIMIT 1`
  );

  if (!row || !row.block_height) {
    return {
      blockNumber: null,
      epoch: null,
      blocksInEpoch: null,
      qcValid: null,
      qcSignatures: null,
      voteParticipationPercent: null,
      gapBlockDetected: false,
    };
  }

  const block = Number(row.block_height);
  return {
    blockNumber: block,
    epoch: row.consensus_epoch ?? Math.floor(block / EPOCH_LENGTH),
    blocksInEpoch: block % EPOCH_LENGTH,
    qcValid: row.qc_valid,
    qcSignatures: row.qc_signatures,
    voteParticipationPercent: row.vote_participation_percent,
    gapBlockDetected: row.gap_block_detected ?? false,
  };
}

export async function getWarRoomState(): Promise<WarRoomState | null> {
  const epoch = await getEpochState();
  if (!epoch) return null;

  const [qcResult, readiness, gapResult, healthResult, fork] = await Promise.all([
    getQcState(),
    getReadiness(epoch.currentEpoch),
    getGapState(),
    getHealthState(),
    getForkState(),
  ]);

  return {
    epoch,
    qc: qcResult.qc,
    readiness,
    gaps: gapResult.gaps,
    health: healthResult.health,
    fork,
    dataAvailability: {
      qcMetrics: qcResult.available,
      validatorPerformance: readiness.topValidators.length > 0,
      gapBlocks: gapResult.available,
      consensusHealth: healthResult.available,
    },
    generatedAt: new Date().toISOString(),
  };
}

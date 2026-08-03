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
 * same reason and needed no change.
 *
 * #896: getHealthState()'s three scored fields (participation, qcValidity,
 * gapRate) and its `trend` field all read from sources that are, as of this
 * fix, permanently or usually empty in production — this module never
 * implemented the #850/#882 measured/unmeasured contract at all, so all
 * four silently rendered fabricated numbers instead of flagging themselves
 * unmeasured. Field-by-field census (the model is #882's PR):
 *
 *   - participation: node_metrics.vote_participation_percent/block_producer
 *     have no writer anywhere in the repo (flagged since #835, never fixed —
 *     a wider gap than #835's own consensus_epoch fix). Was silently read as
 *     0% ("catastrophic", not "healthy", but still fabricated from absent
 *     data). Now unmeasured when the query returns no qualifying row.
 *   - qcValidity: skynet.qc_metrics has no writer (KNOWN_PRE_EXISTING_GAPS,
 *     __tests__/lib/table-writer-guard.test.ts); node_metrics.qc_valid is
 *     NULL in every row (no writer either). Was silently read as 0%. Now
 *     unmeasured when both sources return zero rows, mirroring
 *     app/api/v1/consensus/health-score/route.ts's qcValidity component.
 *   - gapRate: skynet.gap_blocks has no writer (also KNOWN_PRE_EXISTING_GAPS)
 *     — a windowed COUNT(*) of 0 was silently read as "0 gaps" (a false
 *     100), the exact mirror-image bug health-score/route.ts's gapRate
 *     component was corrected for. Now unmeasured unless gap_blocks has EVER
 *     recorded a row (no time window) and blocks were actually observed.
 *   - trend: skynet.consensus_health has no writer (also
 *     KNOWN_PRE_EXISTING_GAPS, #882) — history was always empty and this
 *     defaulted to a hardcoded `{ direction: 'stable', change: 0 }`,
 *     presented as fact to the public, embeddable `/war-room` page (ACL
 *     opened for the XDC Foundation in #824). This is the bug #896 was filed
 *     for. Now unmeasured when consensus_health has never recorded a row.
 *
 * All four now go through lib/measured-contract.ts's combineComponents() /
 * computeTrend() — the #850 contract extracted and shared per #883 — instead
 * of each reimplementing (or, here, omitting) it locally. No proxy source is
 * invented for any of them; each stays honestly unmeasured until it gets a
 * real writer.
 */
import { queryOne, queryAll } from '@/lib/db';
import { toXdcAddress } from '@/lib/ui-utils';
import {
  combineComponents,
  computeTrend,
  DEFAULT_STATUS_THRESHOLDS,
  type ScoredComponent,
  type MeasuredTrend,
  type HealthStatus,
} from '@/lib/measured-contract';

const EPOCH_LENGTH = 900;
const GAP_START = 450;
const GAP_END = 454;
const QUORUM_THRESHOLD = 73;
const QC_RECENT_BLOCKS = 15;
const VALIDATOR_LIMIT = 15;
const GAP_RECENT_LIMIT = 10;

/** Per-query timeout for war-room reads so one slow table cannot hang the endpoint. */
const WAR_ROOM_QUERY_TIMEOUT_MS = 5000;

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
  /** #896: null only when every component below is unmeasured — no signal to score at all. */
  overallScore: number | null;
  /** #896: 'unknown' when a majority of the design weight is unmeasured — never a fabricated verdict. */
  status: HealthStatus;
  /** Sum of nominal weights (0.4/0.3/0.3) actually backed by data this call. 1.0 = fully measured. */
  measuredWeight: number;
  /** Raw diagnostic percentages, always populated (0 when the backing component is unmeasured). */
  participationPercent: number;
  qcValidityPercent: number;
  gapRatePercent: number;
  /** #896: per-field measured/unmeasured detail — see the module doc comment's census. */
  components: {
    participation: ScoredComponent<{ participationPercent: number }>;
    qcValidity: ScoredComponent<{ validQCs: number; totalQCs: number; validityPercent: number }>;
    gapRate: ScoredComponent<{ gapBlocks: number; totalBlocks: number; gapRatePercent: number }>;
  };
  /** #896: null direction/change with `measured: false` when consensus_health has no writer — never a fabricated 'stable'. */
  trend: MeasuredTrend;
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
      ORDER BY m.collected_at DESC`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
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
    [QC_RECENT_BLOCKS],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
  );

  const avg = await queryOne<{ avg_t: string | null; valid_count: string; total_count: string }>(
    `SELECT AVG(time_to_qc_ms) AS avg_t,
       COUNT(*) FILTER (WHERE qc_valid = true) AS valid_count,
       COUNT(*) AS total_count
     FROM skynet.qc_metrics
     WHERE collected_at > NOW() - INTERVAL '1 hour'`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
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
     LIMIT 1`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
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
    [currentEpoch],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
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
    [currentEpoch, VALIDATOR_LIMIT * 4],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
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
    `SELECT COUNT(*) AS total FROM skynet.gap_blocks WHERE detected_at > NOW() - INTERVAL '24 hours'`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
  );
  const blocksRow = await queryOne<{ total: string }>(
    `SELECT COUNT(DISTINCT block_height) AS total
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL AND collected_at > NOW() - INTERVAL '24 hours'`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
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
    [GAP_RECENT_LIMIT],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
  );

  const offenders = await queryAll<{ expected_producer: string; missed_count: string }>(
    `SELECT expected_producer, COUNT(*) AS missed_count
     FROM skynet.gap_blocks
     WHERE detected_at > NOW() - INTERVAL '24 hours'
     GROUP BY expected_producer
     ORDER BY missed_count DESC
     LIMIT 10`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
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

// Same nominal weights as app/api/v1/consensus/health-score/route.ts, so
// "consensus health" means the same thing across both endpoints.
const HEALTH_WEIGHTS = {
  participation: 0.4,
  qcValidity: 0.3,
  gapRate: 0.3,
};

// Exported (unlike its sibling getXState() helpers) so
// __tests__/services/consensus-war-room.test.ts can exercise the #896
// measured/unmeasured contract directly, without reconstructing
// getWarRoomState()'s Promise.all-interleaved call order across five
// concurrent query sequences.
export async function getHealthState(): Promise<{ health: WarRoomHealth; available: boolean }> {
  // #835: this used to filter `WHERE consensus_epoch = $1` against
  // node_metrics — always zero rows, since that column is NULL in every
  // row (see the module doc comment above). The 1-hour recency window
  // already scopes this to "the current epoch" well enough (an XDPoS epoch
  // is ~30 minutes), so the dead epoch filter is simply dropped rather than
  // repointed at a substitute.
  //
  // #896: `participation` is a real per-hour AVG, but
  // vote_participation_percent/block_producer have no writer anywhere in the
  // repo, so this query returns a row with `avg_p: null` in production today
  // (an aggregate over zero qualifying rows) rather than no row at all.
  // `participationMeasured` checks that directly — not a hardcoded false —
  // so it starts reporting real data automatically the day a writer ships.
  const participation = await queryOne<{ avg_p: string | null }>(
    `SELECT AVG(vote_participation_percent) AS avg_p
     FROM skynet.node_metrics
     WHERE collected_at > NOW() - INTERVAL '1 hour'
       AND block_producer IS NOT NULL`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
  );
  const participationMeasured = participation != null && participation.avg_p !== null;
  const participationPercent = participationMeasured ? clamp(num(participation!.avg_p)) : 0;
  const participationScore = participationMeasured ? participationPercent : null;

  // #896: skynet.qc_metrics has no writer (KNOWN_PRE_EXISTING_GAPS,
  // __tests__/lib/table-writer-guard.test.ts); fall back to
  // node_metrics.qc_valid the same way
  // app/api/v1/consensus/health-score/route.ts's qcValidity component does,
  // so both endpoints agree on what "measured" means here. (Unlike that
  // route's OR-on-string fallback, which a bare `COUNT(*)` aggregate always
  // satisfies from the primary query and so never actually falls through,
  // this checks the primary's total explicitly before falling back.)
  const qc = await queryOne<{ valid: string; total: string }>(
    `SELECT
       COUNT(*) FILTER (WHERE qc_valid = true) AS valid,
       COUNT(*) AS total
     FROM skynet.qc_metrics
     WHERE collected_at > NOW() - INTERVAL '1 hour'`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
  );
  const qcFallback = await queryOne<{ valid: string; total: string }>(
    `SELECT
       COUNT(*) FILTER (WHERE qc_valid = true) AS valid,
       COUNT(*) FILTER (WHERE qc_valid IS NOT NULL) AS total
     FROM skynet.node_metrics
     WHERE collected_at > NOW() - INTERVAL '1 hour'
       AND qc_valid IS NOT NULL`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
  );
  const qcHasPrimary = num(qc?.total) > 0;
  const qcValid = qcHasPrimary ? num(qc?.valid) : num(qcFallback?.valid);
  const qcTotal = qcHasPrimary ? num(qc?.total) : num(qcFallback?.total);
  const qcMeasured = qcTotal > 0;
  const qcValidityPercent = qcMeasured ? (qcValid / qcTotal) * 100 : 0;
  const qcScore = qcMeasured ? clamp(qcValidityPercent) : null;

  // #896: skynet.gap_blocks has no writer (also KNOWN_PRE_EXISTING_GAPS) — a
  // windowed COUNT(*) of 0 is indistinguishable from "genuinely zero gaps"
  // without checking all-time existence first, the same #850 correction
  // health-score/route.ts applies via GAP_BLOCKS_EVER_RECORDED_QUERY.
  const gapBlocksEverRecorded = await queryOne<{ has_ever_recorded: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM skynet.gap_blocks) AS has_ever_recorded`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
  );
  const gapBlocksHasWriter = gapBlocksEverRecorded?.has_ever_recorded === true;
  const gaps = await queryOne<{ count: string }>(
    `SELECT COUNT(*) AS count FROM skynet.gap_blocks WHERE detected_at > NOW() - INTERVAL '1 hour'`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
  );
  const blocks = await queryOne<{ total: string }>(
    `SELECT COUNT(DISTINCT block_height) AS total
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL AND collected_at > NOW() - INTERVAL '1 hour'`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
  );
  const gapCount = num(gaps?.count);
  const totalBlocksInWindow = num(blocks?.total);
  const gapMeasured = gapBlocksHasWriter && totalBlocksInWindow > 0;
  const gapRatePercent = gapMeasured ? (gapCount / totalBlocksInWindow) * 100 : 0;
  const gapScore = gapMeasured ? Math.max(0, 100 - gapRatePercent * 10) : null;

  // --- Combine via the shared #883 contract (lib/measured-contract.ts) ---
  const combined = combineComponents(
    [
      {
        key: 'participation',
        weight: HEALTH_WEIGHTS.participation,
        score: participationScore,
        unmeasuredReason: participationMeasured
          ? undefined
          : 'node_metrics.vote_participation_percent/block_producer have no writer anywhere in the repo',
        details: { participationPercent: Math.round(participationPercent * 100) / 100 },
      },
      {
        key: 'qcValidity',
        weight: HEALTH_WEIGHTS.qcValidity,
        score: qcScore,
        unmeasuredReason: qcMeasured
          ? undefined
          : 'no QC data source: skynet.qc_metrics is empty and node_metrics.qc_valid is NULL in every row (no writer)',
        details: {
          validQCs: qcValid,
          totalQCs: qcTotal,
          validityPercent: Math.round(qcValidityPercent * 100) / 100,
        },
      },
      {
        key: 'gapRate',
        weight: HEALTH_WEIGHTS.gapRate,
        score: gapScore,
        unmeasuredReason: gapMeasured
          ? undefined
          : !gapBlocksHasWriter
            ? 'no writer for skynet.gap_blocks (table has never been populated)'
            : 'no blocks observed in skynet.node_metrics in the last hour',
        details: {
          gapBlocks: gapCount,
          totalBlocks: totalBlocksInWindow,
          gapRatePercent: Math.round(gapRatePercent * 1000) / 1000,
        },
      },
    ],
    DEFAULT_STATUS_THRESHOLDS
  );

  const [participationComponent, qcValidityComponent, gapRateComponent] = combined.components as [
    ScoredComponent<{ participationPercent: number }>,
    ScoredComponent<{ validQCs: number; totalQCs: number; validityPercent: number }>,
    ScoredComponent<{ gapBlocks: number; totalBlocks: number; gapRatePercent: number }>,
  ];

  // #896: this is the literal bug this issue was filed for. skynet.
  // consensus_health has no writer (also KNOWN_PRE_EXISTING_GAPS, #882) —
  // history below is permanently empty in production, and this used to
  // default `trend` to a hardcoded `{ direction: 'stable', change: 0 }`
  // presented as fact on the public, embeddable /war-room page (ACL opened
  // for the XDC Foundation in #824). Same all-time-existence check as
  // health-score/route.ts's CONSENSUS_HEALTH_EVER_RECORDED_QUERY.
  const consensusHealthEverRecorded = await queryOne<{ has_ever_recorded: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM skynet.consensus_health) AS has_ever_recorded`
  );
  const consensusHealthHasWriter = consensusHealthEverRecorded?.has_ever_recorded === true;

  const history = await queryAll<{ timestamp: string; score: number }>(
    `SELECT calculated_at AS timestamp, health_score AS score
     FROM skynet.consensus_health
     WHERE calculated_at > NOW() - INTERVAL '24 hours'
     ORDER BY calculated_at ASC
     LIMIT 100`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
  );

  const trend = computeTrend(history, consensusHealthHasWriter, {
    noWriterReason: 'no writer for skynet.consensus_health (table has never been populated)',
  });

  return {
    // "Available" now means what the UI footer ("health history: awaiting
    // snapshots") actually says: whether skynet.consensus_health itself has
    // a writer — not a mix of unrelated participation/QC signals as before.
    available: trend.measured,
    health: {
      overallScore: combined.overallScore,
      status: combined.status,
      measuredWeight: combined.measuredWeight,
      participationPercent: Math.round(participationPercent * 100) / 100,
      qcValidityPercent: Math.round(qcValidityPercent * 100) / 100,
      gapRatePercent: Math.round(gapRatePercent * 1000) / 1000,
      components: {
        participation: participationComponent,
        qcValidity: qcValidityComponent,
        gapRate: gapRateComponent,
      },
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
     LIMIT 5`,
    [],
    { timeout: WAR_ROOM_QUERY_TIMEOUT_MS }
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

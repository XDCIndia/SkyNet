'use client';

import { useState, useEffect, useMemo } from 'react';
import { 
  Blocks,
  Users,
  ShieldCheck,
  AlertTriangle,
  Activity,
  Clock,
  TrendingUp,
  TrendingDown,
  RefreshCw,
  CheckCircle,
  XCircle,
  Gauge,
  Target,
  Timer,
  Award
} from 'lucide-react';
import { ICON_CARD } from '@/lib/design-tokens';
import SectionLabel from '@/components/SectionLabel';

interface EpochStatus {
  currentEpoch: number;
  currentBlock: number;
  blocksInEpoch: number;
  blocksRemaining: number;
  epochProgressPercent: number;
  epochStartBlock: number;
  epochEndBlock: number;
  estimatedTimeToNextEpoch: number;
  averageBlockTime: number;
  nextEpochStartTime: string;
}

interface Validator {
  address: string;
  xdcAddress: string;
  status: 'active' | 'standby' | 'penalized';
  rank?: number;
  stake?: string;
  uptimePercent?: number;
  blocksProduced: number;
  blocksExpected: number;
  blockProductionRate: number;
  votesParticipated: number;
  votesExpected: number;
  voteParticipationPercent: number;
  qcContributions: number;
  qcContributionPercent: number;
  missedBlocks: number;
  gapBlocks: number;
  // #883: skynet.validator_performance is a confirmed no-writer gap table —
  // `overallScore` is `null` and `measured` is `false` when this validator
  // has no performance row, instead of the fabricated `0` this endpoint used
  // to send (which read as "scored, worst possible" for every validator).
  overallScore: number | null;
  measured: boolean;
  unmeasuredReason?: string;
  lastSeen: string;
}

interface QCStats {
  latestBlock: number;
  latestQCValid: boolean;
  signatureCount: number;
  thresholdRequired: number;
  thresholdPercent: number;
  timeToQC: number;
  averageTimeToQC: number;
  qcRate: number;
  recentQCs: {
    blockNumber: number;
    valid: boolean;
    signatures: number;
    timeToQC: number;
  }[];
  // #883: skynet.qc_metrics is a confirmed no-writer gap table — `measured`
  // is false (with unmeasuredReason set) when neither it nor the
  // node_metrics fallback has ever recorded a row, so `latestQCValid`/
  // `qcRate` render as "not measured" rather than a fabricated QC failure.
  measured: boolean;
  unmeasuredReason?: string;
}

interface GapBlock {
  blockNumber: number;
  epochNumber: number;
  roundNumber: number | null;
  expectedProducer: string;
  expectedProducerXdc: string;
  actualProducer: string | null;
  actualProducerXdc: string | null;
  gapType: 'missed_turn' | 'late_block' | 'forked';
  timeToNextBlock: number | null;
  detectedAt: string;
}

// #850: score/weightedScore are null and measured is false when a component
// has no data source (e.g. qcValidity has no writer at all) — the card must
// render that as "not measured", never as a failing 0.
interface HealthScoreComponent<D> {
  score: number | null;
  weight: number;
  effectiveWeight: number;
  weightedScore: number | null;
  measured: boolean;
  unmeasuredReason?: string;
  details: D;
}

interface HealthScore {
  overallScore: number | null;
  status: 'green' | 'yellow' | 'red' | 'unknown';
  measuredWeight: number;
  components: {
    participation: HealthScoreComponent<{
      activeValidators: number;
      totalValidators: number;
      participationPercent: number;
    }>;
    qcValidity: HealthScoreComponent<{
      validQCs: number;
      totalQCs: number;
      validityPercent: number;
      avgTimeToQC: number;
    }>;
    gapRate: HealthScoreComponent<{
      gapBlocks: number;
      totalBlocks: number;
      gapRatePercent: number;
    }>;
  };
  epoch: number;
  // #882: skynet.consensus_health has no writer (0 rows in production), so
  // trend now follows the same measured/unmeasured contract as the score
  // components above rather than defaulting to a fabricated "stable".
  trend: {
    direction: 'improving' | 'stable' | 'declining' | null;
    change: number | null;
    measured: boolean;
    unmeasuredReason?: string;
  };
}

interface GapBlockStats {
  totalGapBlocks: number;
  recentGapBlocks: GapBlock[];
  gapRate: number;
  topOffenders: {
    address: string;
    xdcAddress: string;
    missedCount: number;
  }[];
  // #883: skynet.gap_blocks is a confirmed no-writer gap table — `measured`
  // is false (with unmeasuredReason set) when the table has never recorded a
  // row, so totalGapBlocks/gapRate render as "not measured" rather than a
  // fabricated "0 gaps, perfectly healthy".
  measured: boolean;
  unmeasuredReason?: string;
}

interface MasternodeSealing {
  address: string;
  xdcAddress: string;
  assignedSlots: number;
  sealedSlots: number;
  missedSlots: number;
  sealRate: number | null;
}

interface EpochSealing {
  epoch: number;
  startBlock: number;
  endBlock: number;
  status: 'ok' | 'no_data' | 'unavailable';
  source: 'cache' | 'computed' | null;
  error?: string;
  masternodes: MasternodeSealing[];
  summary: {
    masternodeCount: number;
    assignedSlots: number;
    sealedSlots: number;
    missedSlots: number;
    observedBlocks: number;
    sealRate: number | null;
  };
  computedAt: string;
}

interface SealingResponse {
  status: 'ok' | 'no_data' | 'unavailable';
  error?: string;
  recentEpochs?: {
    epoch: number;
    masternodeCount: number;
    assignedSlots: number;
    sealedSlots: number;
    missedSlots: number;
    sealRate: number | null;
    computedAt: string | null;
  }[];
  latest?: EpochSealing | null;
}

/**
 * Live epoch progress ring (#107 — "live epoch ring" ask). Pure SVG, no
 * charting dependency: a track circle plus a rotated progress arc sized by
 * percent complete through the current 900-block epoch.
 */
function EpochRing({ percent, size = 76 }: { percent: number; size?: number }) {
  const stroke = 7;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, percent));
  const dash = (clamped / 100) * circumference;

  return (
    <div className="relative flex-shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" role="img" aria-label={`Epoch progress: ${clamped.toFixed(1)}%`}>
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--bg-hover)" strokeWidth={stroke} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--accent-blue)"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={`${dash} ${circumference - dash}`}
        />
      </svg>
      <div className="absolute inset-0 flex items-center justify-center">
        <span className="text-xs font-medium text-[var(--text-primary)] font-mono-nums">
          {clamped.toFixed(0)}%
        </span>
      </div>
    </div>
  );
}

export default function ConsensusDashboard() {
  const [epochStatus, setEpochStatus] = useState<EpochStatus | null>(null);
  const [validators, setValidators] = useState<Validator[]>([]);
  const [validatorSummary, setValidatorSummary] = useState<any>(null);
  const [qcStats, setQcStats] = useState<QCStats | null>(null);
  const [gapStats, setGapStats] = useState<GapBlockStats | null>(null);
  const [healthScore, setHealthScore] = useState<HealthScore | null>(null);
  const [sealing, setSealing] = useState<EpochSealing | null>(null);
  const [sealingEpochs, setSealingEpochs] = useState<SealingResponse['recentEpochs']>([]);
  const [sealingStatus, setSealingStatus] = useState<SealingResponse['status'] | null>(null);
  const [sealingError, setSealingError] = useState<string | null>(null);
  const [sealingEpoch, setSealingEpoch] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Initialized to null to avoid SSR/client hydration mismatch (#462);
  // populated by fetchData() on mount.
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [activeTab, setActiveTab] = useState<'overview' | 'validators' | 'gaps' | 'sealing'>('overview');

  const fetchSealing = async (epoch?: number | null, signal?: AbortSignal) => {
    try {
      const url = epoch != null
        ? `/api/v1/consensus/sealing-accountability?epoch=${epoch}`
        : '/api/v1/consensus/sealing-accountability';
      const res = await fetch(url, { signal });
      if (!res.ok) return;
      const json = await res.json();
      // A newer fetch (or unmount) superseded this one — drop the result (#462).
      if (signal?.aborted) return;
      if (!json.success) return;
      const data: SealingResponse = json.data;
      if (data.recentEpochs) {
        // Default view: recent epochs list + latest epoch detail
        setSealingEpochs(data.recentEpochs);
        setSealingStatus(data.status);
        setSealingError(data.error || null);
        if (data.latest) {
          setSealing(data.latest);
          setSealingEpoch(data.latest.epoch);
        }
      } else {
        // Single-epoch view
        const single = data as unknown as EpochSealing;
        setSealingStatus(single.status);
        setSealingError(single.error || null);
        setSealing(single);
        setSealingEpoch(single.epoch);
      }
    } catch {
      // Sealing panel degrades silently — other tabs still work
    }
  };

  // Fetch all consensus data. Accepts an AbortSignal so overlapping polls
  // can't race — stale responses are discarded (#462).
  const fetchData = async (signal?: AbortSignal) => {
    try {
      setLoading(true);
      const [epochRes, validatorsRes, qcRes, gapsRes, healthRes] = await Promise.all([
        fetch('/api/v1/consensus/epoch-status', { signal }),
        fetch('/api/v1/consensus/validators', { signal }),
        fetch('/api/v1/consensus/qc-stats', { signal }),
        fetch('/api/v1/consensus/gap-blocks', { signal }),
        fetch('/api/v1/consensus/health-score', { signal })
      ]);

      if (!epochRes.ok || !validatorsRes.ok || !qcRes.ok || !gapsRes.ok || !healthRes.ok) {
        throw new Error('Failed to fetch consensus data');
      }

      const [epochData, validatorsData, qcData, gapsData, healthData] = await Promise.all([
        epochRes.json(),
        validatorsRes.json(),
        qcRes.json(),
        gapsRes.json(),
        healthRes.json()
      ]);

      // A newer fetch (or unmount) superseded this one — drop the result.
      if (signal?.aborted) return;

      if (epochData.success) setEpochStatus(epochData.data);
      if (validatorsData.success) {
        setValidators(validatorsData.data.validators);
        setValidatorSummary(validatorsData.data.summary);
      }
      if (qcData.success) setQcStats(qcData.data);
      if (gapsData.success) setGapStats(gapsData.data);
      if (healthData.success) setHealthScore(healthData.data);

      setLastUpdated(new Date());
      setError(null);
    } catch (err: any) {
      if (signal?.aborted) return;
      setError(err.message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    const load = () => fetchData(controller.signal);
    load();
    fetchSealing(undefined, controller.signal);
    const interval = setInterval(load, 30000);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, []);

  const formatTime = (seconds: number) => {
    const hours = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    if (hours > 0) return `${hours}h ${mins}m`;
    if (mins > 0) return `${mins}m ${secs}s`;
    return `${secs}s`;
  };

  const formatNumber = (num: number | null | undefined) => {
    if (num === null || num === undefined) return '-';
    return num.toLocaleString();
  };

  const getScoreColor = (score: number) => {
    if (score >= 80) return 'text-green-500';
    if (score >= 50) return 'text-yellow-500';
    return 'text-red-500';
  };

  // #883: mirrors getHealthStatusColor's neutral-for-unmeasured principle
  // below — a `null` overallScore (skynet.validator_performance has no row
  // for this validator) is not a bad score, it is no score, and must not
  // fall through to the red styling a genuinely low number would get.
  const getValidatorScoreColor = (score: number | null) => (score === null ? 'text-[var(--text-muted)]' : getScoreColor(score));

  const getScoreBg = (score: number) => {
    if (score >= 80) return 'bg-green-500/10 border-green-500/30';
    if (score >= 50) return 'bg-yellow-500/10 border-yellow-500/30';
    return 'bg-red-500/10 border-red-500/30';
  };

  // #850: the health score's `status` can be `unknown` when a majority of
  // its weight is unmeasured — that must render as a distinct neutral state,
  // never fall through to the red styling `getScoreColor`/`getScoreBg` would
  // otherwise pick for a low/absent number.
  const getHealthStatusColor = (status: HealthScore['status']) => {
    if (status === 'unknown') return 'text-[var(--text-muted)]';
    if (status === 'green') return 'text-green-500';
    if (status === 'yellow') return 'text-yellow-500';
    return 'text-red-500';
  };

  const getHealthStatusBg = (status: HealthScore['status']) => {
    if (status === 'unknown') return 'bg-[var(--bg-hover)] border-[var(--border-subtle)]';
    if (status === 'green') return 'bg-green-500/10 border-green-500/30';
    if (status === 'yellow') return 'bg-yellow-500/10 border-yellow-500/30';
    return 'bg-red-500/10 border-red-500/30';
  };

  const activeValidators = validators.filter(v => v.status === 'active');
  // #883: `overallScore` is `null` (not a fabricated 0) when unmeasured —
  // exclude it explicitly rather than relying on `null >= 80`/`null < 50`
  // coercion, so an unmeasured validator can never silently count as either.
  const highPerformers = validators.filter(v => v.overallScore !== null && v.overallScore >= 80);
  const lowPerformers = validators.filter(v => v.overallScore !== null && v.overallScore < 50 && v.overallScore > 0);

  return (
    <div className="p-6 max-w-[1600px] mx-auto">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-6 gap-4">
        <div>
          <div className="mb-1">
            <SectionLabel label="consensus" />
          </div>
          <h1 className="text-2xl font-medium text-[var(--text-primary)] flex items-center gap-2">
            <ShieldCheck className={`${ICON_CARD} text-[var(--accent-blue)]`} />
            XDPoS 2.0 Consensus
          </h1>
          <p className="text-[var(--text-secondary)] mt-1">
            Real-time consensus monitoring and validator performance
          </p>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm text-[var(--text-muted)] font-mono-nums">
            Last updated: {lastUpdated ? lastUpdated.toLocaleTimeString() : '—'}
          </span>
          <button
            onClick={() => fetchData()}
            disabled={loading}
            className="flex items-center gap-2 px-4 py-2 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl hover:bg-[var(--accent-blue)]/90 disabled:opacity-50 transition-colors"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Error Message */}
      {error && (
        <div className="mb-6 p-4 bg-red-500/10 border border-red-500/30 rounded-xl text-red-500">
          {error}
        </div>
      )}

      {/* Tab Navigation */}
      <div className="flex items-center gap-2 mb-6 border-b border-[var(--border-subtle)]">
        {(['overview', 'validators', 'gaps', 'sealing'] as const).map(tab => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={`px-4 py-2 text-sm font-medium transition-colors border-b-2 -mb-px ${
              activeTab === tab
                ? 'text-[var(--accent-blue)] border-[var(--accent-blue)]'
                : 'text-[var(--text-secondary)] border-transparent hover:text-[var(--text-primary)]'
            }`}
          >
            {tab === 'overview' && 'Overview'}
            {tab === 'validators' && `Validators (${validatorSummary?.total || 0})`}
            {tab === 'gaps' && `Gap Blocks (${gapStats?.totalGapBlocks || 0})`}
            {tab === 'sealing' && 'Sealing'}
          </button>
        ))}
      </div>

      {/* Overview Tab */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          {/* Health Score Card */}
          {healthScore && (
            <div className={`card-xdc ${getHealthStatusBg(healthScore.status)}`}>
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div className="flex items-center gap-4">
                  <div className={`w-16 h-16 rounded-xl flex items-center justify-center ${getHealthStatusBg(healthScore.status)}`}>
                    <Gauge className={`w-8 h-8 ${getHealthStatusColor(healthScore.status)}`} />
                  </div>
                  <div>
                    <p className="text-sm text-[var(--text-secondary)]">Consensus Health Score</p>
                    <div className="flex items-baseline gap-2">
                      <span className={`text-2xl font-medium font-mono-nums ${getHealthStatusColor(healthScore.status)}`}>
                        {healthScore.overallScore ?? '—'}
                      </span>
                      <span className="text-sm text-[var(--text-muted)]">/ 100</span>
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <div className="text-right">
                    <p className="text-sm text-[var(--text-secondary)]">Trend</p>
                    {/* #882: consensus_health has no writer, so trend follows the same
                        measured/unmeasured contract as the score components below —
                        render "Not measured" honestly instead of a blank or a fabricated
                        "stable" arrow. */}
                    {healthScore.trend.measured ? (
                      <div className={`flex items-center gap-1 ${
                        healthScore.trend.direction === 'improving' ? 'text-green-500' :
                        healthScore.trend.direction === 'declining' ? 'text-red-500' :
                        'text-[var(--text-muted)]'
                      }`}>
                        {healthScore.trend.direction === 'improving' && <TrendingUp className="w-4 h-4" />}
                        {healthScore.trend.direction === 'declining' && <TrendingDown className="w-4 h-4" />}
                        {healthScore.trend.direction === 'stable' && <Activity className="w-4 h-4" />}
                        <span className="font-medium font-mono-nums">
                          {(healthScore.trend.change ?? 0) > 0 ? '+' : ''}{healthScore.trend.change}
                        </span>
                      </div>
                    ) : (
                      <div
                        className="flex items-center gap-1 text-[var(--text-muted)]"
                        title={healthScore.trend.unmeasuredReason}
                      >
                        <span className="text-sm font-medium">Not measured</span>
                      </div>
                    )}
                  </div>
                  <div className={`px-3 py-1.5 rounded-full text-sm font-medium ${getHealthStatusBg(healthScore.status)} ${getHealthStatusColor(healthScore.status)}`}>
                    {healthScore.status?.toUpperCase()}
                  </div>
                </div>
              </div>

              {/* #850: status `unknown` means a majority of the components below
                  are unmeasured — call that out explicitly instead of leaving the
                  operator to infer it from a blank/zero-looking card. */}
              {healthScore.status === 'unknown' && (
                <p className="mt-4 text-sm text-[var(--text-muted)]">
                  Not enough measured data to score consensus health yet ({Math.round(healthScore.measuredWeight * 100)}% of components have a data source) — this is a telemetry gap, not a reported network problem.
                </p>
              )}

              {/* Score Components */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-6 pt-6 border-t border-[var(--border-subtle)]">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm text-[var(--text-secondary)]">Participation</span>
                    <span className="text-sm font-medium">{healthScore.components.participation.weight * 100}% weight</span>
                  </div>
                  {healthScore.components.participation.measured ? (
                    <>
                      <div className="w-full h-2 bg-[var(--bg-hover)] rounded-full overflow-hidden">
                        <div
                          className="h-full bg-[var(--accent-blue)] rounded-full"
                          style={{ width: `${healthScore.components.participation.score}%` }}
                        />
                      </div>
                      <p className="text-xs text-[var(--text-muted)] mt-1">
                        {healthScore.components.participation.details.activeValidators} / {healthScore.components.participation.details.totalValidators} validators active
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="w-full h-2 bg-[var(--bg-hover)] rounded-full overflow-hidden" />
                      <p className="text-xs text-[var(--text-muted)] mt-1">
                        Not measured — {healthScore.components.participation.unmeasuredReason}
                      </p>
                    </>
                  )}
                </div>
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm text-[var(--text-secondary)]">QC Validity</span>
                    <span className="text-sm font-medium">{healthScore.components.qcValidity.weight * 100}% weight</span>
                  </div>
                  {healthScore.components.qcValidity.measured ? (
                    <>
                      <div className="w-full h-2 bg-[var(--bg-hover)] rounded-full overflow-hidden">
                        <div
                          className="h-full bg-[var(--success)] rounded-full"
                          style={{ width: `${healthScore.components.qcValidity.score}%` }}
                        />
                      </div>
                      <p className="text-xs text-[var(--text-muted)] mt-1">
                        {healthScore.components.qcValidity.details.validQCs} / {healthScore.components.qcValidity.details.totalQCs} valid QCs
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="w-full h-2 bg-[var(--bg-hover)] rounded-full overflow-hidden" />
                      <p className="text-xs text-[var(--text-muted)] mt-1">
                        Not measured — {healthScore.components.qcValidity.unmeasuredReason}
                      </p>
                    </>
                  )}
                </div>
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm text-[var(--text-secondary)]">Gap Rate</span>
                    <span className="text-sm font-medium">{healthScore.components.gapRate.weight * 100}% weight</span>
                  </div>
                  {healthScore.components.gapRate.measured ? (
                    <>
                      <div className="w-full h-2 bg-[var(--bg-hover)] rounded-full overflow-hidden">
                        <div
                          className="h-full bg-[var(--warning)] rounded-full"
                          style={{ width: `${healthScore.components.gapRate.score}%` }}
                        />
                      </div>
                      <p className="text-xs text-[var(--text-muted)] mt-1">
                        {healthScore.components.gapRate.details.gapRatePercent.toFixed(2)}% gap rate
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="w-full h-2 bg-[var(--bg-hover)] rounded-full overflow-hidden" />
                      <p className="text-xs text-[var(--text-muted)] mt-1">
                        Not measured — {healthScore.components.gapRate.unmeasuredReason}
                      </p>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Stats Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            {/* Epoch Status */}
            <div className="card-xdc">
              <div className="flex items-center gap-2 mb-3">
                <Blocks className="w-5 h-5 text-[var(--accent-blue)]" />
                <span className="text-sm font-medium text-[var(--text-secondary)]">Epoch Status</span>
              </div>
              {epochStatus ? (
                <div className="flex items-center gap-4">
                  <EpochRing percent={epochStatus.epochProgressPercent} />
                  <div className="min-w-0">
                    <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                      #{formatNumber(epochStatus.currentEpoch)}
                    </p>
                    <p className="text-xs text-[var(--text-muted)] mt-1 font-mono-nums">
                      {epochStatus.blocksInEpoch} / 900 blocks
                    </p>
                    <p className="text-xs text-[var(--text-muted)] font-mono-nums">
                      {epochStatus.blocksRemaining} remaining
                    </p>
                  </div>
                </div>
              ) : (
                <div className="skeleton h-16 rounded-xl" />
              )}
            </div>

            {/* Block Height */}
            <div className="card-xdc">
              <div className="flex items-center gap-2 mb-3">
                <Target className="w-5 h-5 text-[var(--purple)]" />
                <span className="text-sm font-medium text-[var(--text-secondary)]">Current Block</span>
              </div>
              {epochStatus ? (
                <>
                  <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                    {formatNumber(epochStatus.currentBlock)}
                  </p>
                  <p className="text-sm text-[var(--text-muted)] mt-2 font-mono-nums">
                    Next epoch: #{formatNumber(epochStatus.epochEndBlock + 1)}
                  </p>
                  <p className="text-xs text-[var(--text-tertiary)] mt-1 font-mono-nums">
                    ~{formatTime(epochStatus.estimatedTimeToNextEpoch)} remaining
                  </p>
                </>
              ) : (
                <div className="skeleton h-16 rounded-xl" />
              )}
            </div>

            {/* QC Status */}
            <div className="card-xdc">
              <div className="flex items-center gap-2 mb-3">
                <ShieldCheck className="w-5 h-5 text-[var(--success)]" />
                <span className="text-sm font-medium text-[var(--text-secondary)]">Latest QC</span>
              </div>
              {qcStats ? (
                qcStats.measured ? (
                  <>
                    <div className="flex items-center gap-2">
                      {qcStats.latestQCValid ? (
                        <CheckCircle className="w-6 h-6 text-green-500" />
                      ) : (
                        <XCircle className="w-6 h-6 text-red-500" />
                      )}
                      <span className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                        {qcStats.signatureCount} / {qcStats.thresholdRequired}
                      </span>
                    </div>
                    <p className="text-sm text-[var(--text-muted)] mt-2 font-mono-nums">
                      Signatures ({qcStats.thresholdPercent}% threshold)
                    </p>
                    <p className="text-xs text-[var(--text-tertiary)] mt-1 font-mono-nums">
                      Time to QC: {qcStats.timeToQC}ms (avg: {qcStats.averageTimeToQC}ms)
                    </p>
                  </>
                ) : (
                  // #883: skynet.qc_metrics has no writer — never render a red
                  // XCircle / "0 / 0 signatures" here, which would read as an
                  // actively failing QC rather than the absence of any data
                  // source to measure at all.
                  <p className="text-sm text-[var(--text-tertiary)]" title={qcStats.unmeasuredReason}>
                    Not measured — no QC data source
                  </p>
                )
              ) : (
                <div className="skeleton h-16 rounded-xl" />
              )}
            </div>

            {/* Active Validators */}
            <div className="card-xdc">
              <div className="flex items-center gap-2 mb-3">
                <Users className="w-5 h-5 text-[var(--warning)]" />
                <span className="text-sm font-medium text-[var(--text-secondary)]">Validators</span>
              </div>
              {validatorSummary ? (
                <>
                  <div className="flex items-baseline gap-2">
                    <span className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                      {validatorSummary.active}
                    </span>
                    <span className="text-sm text-[var(--text-muted)] font-mono-nums">/ {validatorSummary.total}</span>
                  </div>
                  <div className="flex items-center gap-4 mt-2">
                    <span className="text-xs text-green-500 font-mono-nums">{validatorSummary.highPerformers} high</span>
                    {validatorSummary.lowPerformers > 0 && (
                      <span className="text-xs text-red-500 font-mono-nums">{validatorSummary.lowPerformers} low</span>
                    )}
                  </div>
                  <p className="text-xs text-[var(--text-tertiary)] mt-1 font-mono-nums" title={validatorSummary.unmeasuredReason}>
                    Avg score: {validatorSummary.averageScore === null ? 'Unmeasured' : validatorSummary.averageScore}
                  </p>
                </>
              ) : (
                <div className="skeleton h-16 rounded-xl" />
              )}
            </div>
          </div>

          {/* Recent QC History */}
          {qcStats && qcStats.recentQCs.length > 0 && (
            <div className="card-xdc">
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-base font-medium text-[var(--text-primary)] flex items-center gap-2">
                  <Timer className={`${ICON_CARD} text-[var(--accent-blue)]`} />
                  Recent QC Formation
                </h3>
                <span className="text-sm text-[var(--text-muted)]">
                  {qcStats.qcRate}% success rate
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-5 md:grid-cols-10 gap-2">
                {qcStats.recentQCs.slice(0, 10).map((qc, i) => (
                  <div 
                    key={i}
                    className={`p-2 rounded-xl text-center ${
                      qc.valid 
                        ? 'bg-green-500/10 border border-green-500/30' 
                        : 'bg-red-500/10 border border-red-500/30'
                    }`}
                    title={`Block ${qc.blockNumber}: ${qc.signatures} signatures, ${qc.timeToQC}ms`}
                  >
                    <div className={`w-3 h-3 rounded-full mx-auto mb-1 ${qc.valid ? 'bg-green-500' : 'bg-red-500'}`} />
                    <p className="text-xs text-[var(--text-muted)]">{qc.signatures}</p>
                  </div>
                ))}
              </div>
              <p className="text-xs text-[var(--text-muted)] mt-3">
                Showing last {Math.min(qcStats.recentQCs.length, 10)} blocks • Green = valid QC, Red = invalid
              </p>
            </div>
          )}
        </div>
      )}

      {/* Validators Tab */}
      {activeTab === 'validators' && (
        <div className="space-y-6">
          {/* Validator Summary — includes a standby/penalized breakdown
              (#107 "penalty tracker" ask) using fields the API already
              computes (validatorSummary.standby/penalized) but the page
              previously left unrendered. */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
            <div className="card-xdc text-center">
              <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">{validatorSummary?.total || 0}</p>
              <p className="text-sm text-[var(--text-secondary)]">Total Validators</p>
            </div>
            <div className="card-xdc text-center">
              <p className="text-2xl font-medium text-green-500 font-mono-nums">{validatorSummary?.active || 0}</p>
              <p className="text-sm text-[var(--text-secondary)]">Active</p>
            </div>
            <div className="card-xdc text-center">
              <p className="text-2xl font-medium text-yellow-500 font-mono-nums">{validatorSummary?.standby || 0}</p>
              <p className="text-sm text-[var(--text-secondary)]">Standby</p>
            </div>
            <div className="card-xdc text-center">
              <p className="text-2xl font-medium text-red-500 font-mono-nums">{validatorSummary?.penalized || 0}</p>
              <p className="text-sm text-[var(--text-secondary)]">Penalized</p>
            </div>
            <div className="card-xdc text-center">
              <p className="text-2xl font-medium text-[var(--warning)] font-mono-nums">{highPerformers.length}</p>
              <p className="text-sm text-[var(--text-secondary)]">High Performers (≥80)</p>
            </div>
            <div className="card-xdc text-center">
              <p className="text-2xl font-medium text-[var(--accent-blue)] font-mono-nums" title={validatorSummary?.unmeasuredReason}>
                {validatorSummary?.averageScore == null ? 'Unmeasured' : validatorSummary.averageScore}
              </p>
              <p className="text-sm text-[var(--text-secondary)]">Average Score</p>
            </div>
          </div>

          {/* Validators Table */}
          <div className="card-xdc overflow-hidden">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-medium text-[var(--text-primary)] flex items-center gap-2">
                <Award className={`${ICON_CARD} text-[var(--accent-blue)]`} />
                Validator Performance
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="bg-[var(--bg-hover)]">
                    <th className="px-4 py-3 text-left text-xs font-medium text-[var(--text-muted)] uppercase">Rank</th>
                    <th className="px-4 py-3 text-left text-xs font-medium text-[var(--text-muted)] uppercase">Address</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">Status</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">Score</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">Blocks</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">Votes %</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">QC %</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">Missed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {validators.slice(0, 20).map((validator) => (
                    <tr key={validator.address} className="hover:bg-[var(--bg-hover)]">
                      <td className="px-4 py-3 text-sm text-[var(--text-secondary)]">
                        #{validator.rank}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-col">
                          <span className="text-sm font-mono text-[var(--text-primary)]">
                            {validator.xdcAddress.slice(0, 12)}...{validator.xdcAddress.slice(-8)}
                          </span>
                          {validator.stake && (
                            <span className="text-xs text-[var(--text-muted)]">{validator.stake} XDC</span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs ${
                          validator.status === 'active' 
                            ? 'bg-green-500/20 text-green-500' 
                            : validator.status === 'standby'
                            ? 'bg-yellow-500/20 text-yellow-500'
                            : 'bg-red-500/20 text-red-500'
                        }`}>
                          {validator.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span
                          className={`text-sm font-medium font-mono-nums ${getValidatorScoreColor(validator.overallScore)}`}
                          title={validator.measured ? undefined : validator.unmeasuredReason}
                        >
                          {validator.measured ? validator.overallScore : 'Unmeasured'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-center text-sm text-[var(--text-secondary)] font-mono-nums">
                        {validator.blocksProduced} / {validator.blocksExpected}
                        <span className="text-xs text-[var(--text-muted)] ml-1">
                          ({validator.blockProductionRate.toFixed(0)}%)
                        </span>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <div className="flex items-center justify-center gap-2">
                          <div className="w-12 h-1.5 bg-[var(--bg-hover)] rounded-full overflow-hidden">
                            <div
                              className={`h-full rounded-full ${
                                validator.voteParticipationPercent >= 80 ? 'bg-green-500' : validator.voteParticipationPercent >= 50 ? 'bg-yellow-500' : 'bg-red-500'
                              }`}
                              style={{ width: `${Math.min(validator.voteParticipationPercent, 100)}%` }}
                            />
                          </div>
                          <span className="text-sm text-[var(--text-secondary)] font-mono-nums">
                            {validator.voteParticipationPercent.toFixed(1)}%
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <div className="flex items-center justify-center gap-2">
                          <div className="w-12 h-1.5 bg-[var(--bg-hover)] rounded-full overflow-hidden">
                            <div
                              className={`h-full rounded-full ${
                                validator.qcContributionPercent >= 80 ? 'bg-green-500' : validator.qcContributionPercent >= 50 ? 'bg-yellow-500' : 'bg-red-500'
                              }`}
                              style={{ width: `${Math.min(validator.qcContributionPercent, 100)}%` }}
                            />
                          </div>
                          <span className="text-sm text-[var(--text-secondary)] font-mono-nums">
                            {validator.qcContributionPercent.toFixed(1)}%
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-center">
                        {validator.missedBlocks > 0 ? (
                          <span className="text-sm text-red-500 font-mono-nums">{validator.missedBlocks}</span>
                        ) : (
                          <span className="text-sm text-green-500">-</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Gap Blocks Tab */}
      {activeTab === 'gaps' && (
        <div className="space-y-6">
          {/* Gap Stats */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="card-xdc text-center">
              {gapStats?.measured ? (
                <p className="text-2xl font-medium text-red-500 font-mono-nums">{gapStats.totalGapBlocks}</p>
              ) : (
                // #883: skynet.gap_blocks has no writer — a real "0" and an
                // unmeasured "no data" must render differently, never both as
                // a plain "0" that reads as "zero gaps, perfectly healthy".
                <p className="text-2xl font-medium text-[var(--text-tertiary)]" title={gapStats?.unmeasuredReason}>
                  N/A
                </p>
              )}
              <p className="text-sm text-[var(--text-secondary)]">Total Gap Blocks (24h)</p>
            </div>
            <div className="card-xdc text-center">
              {gapStats?.measured ? (
                <p className="text-2xl font-medium text-[var(--warning)] font-mono-nums">
                  {gapStats.gapRate.toFixed(2)}%
                </p>
              ) : (
                <p className="text-2xl font-medium text-[var(--text-tertiary)]" title={gapStats?.unmeasuredReason}>
                  N/A
                </p>
              )}
              <p className="text-sm text-[var(--text-secondary)]">Gap Rate</p>
            </div>
            <div className="card-xdc text-center">
              <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                {gapStats?.topOffenders?.length || 0}
              </p>
              <p className="text-sm text-[var(--text-secondary)]">Validators with Gaps</p>
            </div>
            <div className="card-xdc text-center">
              <p className="text-2xl font-medium text-[var(--accent-blue)] font-mono-nums">
                {gapStats?.recentGapBlocks?.[0]?.blockNumber ?
                  `#${gapStats.recentGapBlocks[0].blockNumber.toLocaleString()}` :
                  '-'
                }
              </p>
              <p className="text-sm text-[var(--text-secondary)]">Latest Gap</p>
            </div>
          </div>

          {/* Top Offenders */}
          {gapStats?.topOffenders && gapStats.topOffenders.length > 0 && (
            <div className="card-xdc">
              <h3 className="text-base font-medium text-[var(--text-primary)] flex items-center gap-2 mb-4">
                <AlertTriangle className={`${ICON_CARD} text-red-500`} />
                Top Offenders
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {gapStats.topOffenders.slice(0, 6).map((offender, i) => (
                  <div key={offender.address} className="flex items-center justify-between p-3 bg-[var(--bg-hover)] rounded-xl">
                    <div className="flex items-center gap-3">
                      <span className="text-sm text-[var(--text-muted)]">#{i + 1}</span>
                      <div>
                        <p className="text-sm font-mono text-[var(--text-primary)]">
                          {offender.xdcAddress.slice(0, 10)}...{offender.xdcAddress.slice(-6)}
                        </p>
                      </div>
                    </div>
                    <span className="text-sm font-medium text-red-500">{offender.missedCount} missed</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Recent Gap Blocks */}
          <div className="card-xdc overflow-hidden">
            <h3 className="text-base font-medium text-[var(--text-primary)] flex items-center gap-2 mb-4">
              <Clock className={`${ICON_CARD} text-[var(--accent-blue)]`} />
              Recent Gap Blocks
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="bg-[var(--bg-hover)]">
                    <th className="px-4 py-3 text-left text-xs font-medium text-[var(--text-muted)] uppercase">Block</th>
                    <th className="px-4 py-3 text-left text-xs font-medium text-[var(--text-muted)] uppercase">Epoch</th>
                    <th className="px-4 py-3 text-left text-xs font-medium text-[var(--text-muted)] uppercase">Expected Producer</th>
                    <th className="px-4 py-3 text-left text-xs font-medium text-[var(--text-muted)] uppercase">Actual Producer</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">Type</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {gapStats?.recentGapBlocks?.slice(0, 20).map((gap) => (
                    <tr key={gap.blockNumber} className="hover:bg-[var(--bg-hover)]">
                      <td className="px-4 py-3 text-sm font-mono text-[var(--text-primary)]">
                        #{gap.blockNumber.toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-sm text-[var(--text-secondary)]">
                        {gap.epochNumber}
                      </td>
                      <td className="px-4 py-3 text-sm font-mono text-red-400">
                        {gap.expectedProducerXdc.slice(0, 12)}...{gap.expectedProducerXdc.slice(-8)}
                      </td>
                      <td className="px-4 py-3 text-sm font-mono text-green-400">
                        {gap.actualProducerXdc 
                          ? `${gap.actualProducerXdc.slice(0, 12)}...${gap.actualProducerXdc.slice(-8)}`
                          : '-'
                        }
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs ${
                          gap.gapType === 'missed_turn' 
                            ? 'bg-red-500/20 text-red-500' 
                            : gap.gapType === 'late_block'
                            ? 'bg-yellow-500/20 text-yellow-500'
                            : 'bg-orange-500/20 text-orange-500'
                        }`}>
                          {gap.gapType.replace('_', ' ')}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-center text-sm text-[var(--text-muted)]">
                        {new Date(gap.detectedAt).toLocaleTimeString()}
                      </td>
                    </tr>
                  ))}
                  {(!gapStats?.recentGapBlocks || gapStats.recentGapBlocks.length === 0) && (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-[var(--text-muted)]">
                        No gap blocks detected in the last 24 hours. Great job validators! 🎉
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
      {/* Sealing Accountability Tab */}
      {activeTab === 'sealing' && (
        <div className="space-y-6">
          {/* Epoch summary cards */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="card-xdc text-center">
              <p className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">
                {sealing ? `#${sealing.epoch.toLocaleString()}` : '-'}
              </p>
              <p className="text-sm text-[var(--text-secondary)]">Epoch</p>
            </div>
            <div className="card-xdc text-center">
              <p className={`text-2xl font-medium font-mono-nums ${getScoreColor(sealing?.summary.sealRate ?? 0)}`}>
                {sealing?.summary.sealRate != null ? `${sealing.summary.sealRate.toFixed(1)}%` : '-'}
              </p>
              <p className="text-sm text-[var(--text-secondary)]">Network Seal Rate</p>
            </div>
            <div className="card-xdc text-center">
              <p className="text-2xl font-medium text-green-500 font-mono-nums">
                {sealing ? `${sealing.summary.sealedSlots}/${sealing.summary.assignedSlots}` : '-'}
              </p>
              <p className="text-sm text-[var(--text-secondary)]">Slots Sealed</p>
            </div>
            <div className="card-xdc text-center">
              <p className="text-2xl font-medium text-red-500 font-mono-nums">{sealing?.summary.missedSlots ?? '-'}</p>
              <p className="text-sm text-[var(--text-secondary)]">Slots Missed</p>
            </div>
          </div>

          {/* Degraded states */}
          {sealingStatus && sealingStatus !== 'ok' && (
            <div className="p-4 bg-yellow-500/10 border border-yellow-500/30 rounded-xl text-yellow-500">
              {sealingStatus === 'unavailable'
                ? `Sealing data unavailable — ${sealingError || 'RPC unreachable'}. Showing cached data when present.`
                : sealingError || 'No sealing data for this epoch yet.'}
            </div>
          )}

          {/* Epoch selector */}
          {sealingEpochs && sealingEpochs.length > 0 && (
            <div className="card-xdc">
              <h3 className="text-base font-medium text-[var(--text-primary)] flex items-center gap-2 mb-4">
                <Clock className={`${ICON_CARD} text-[var(--accent-blue)]`} />
                Recent Epochs
              </h3>
              <div className="flex flex-wrap gap-2">
                {sealingEpochs.slice(0, 10).map((e) => (
                  <button
                    key={e.epoch}
                    onClick={() => fetchSealing(e.epoch)}
                    title={`Epoch ${e.epoch}: ${e.sealedSlots}/${e.assignedSlots} slots sealed`}
                    className={`px-3 py-2 rounded-xl text-sm border transition-colors ${
                      sealingEpoch === e.epoch
                        ? 'border-[var(--accent-blue)] bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span className="font-medium">#{e.epoch}</span>
                    <span className={`ml-2 ${getScoreColor(e.sealRate ?? 0)}`}>
                      {e.sealRate != null ? `${e.sealRate.toFixed(0)}%` : '-'}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Per-masternode table */}
          <div className="card-xdc overflow-hidden">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-medium text-[var(--text-primary)] flex items-center gap-2">
                <Award className={`${ICON_CARD} text-[var(--accent-blue)]`} />
                Masternode Sealing{sealing ? ` — Epoch #${sealing.epoch.toLocaleString()}` : ''}
              </h3>
              {sealing?.source && (
                <span className="text-xs text-[var(--text-muted)]">
                  source: {sealing.source} • computed {new Date(sealing.computedAt).toLocaleTimeString()}
                </span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="bg-[var(--bg-hover)]">
                    <th className="px-4 py-3 text-left text-xs font-medium text-[var(--text-muted)] uppercase">Masternode</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">Assigned</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">Sealed</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">Missed</th>
                    <th className="px-4 py-3 text-center text-xs font-medium text-[var(--text-muted)] uppercase">Seal Rate</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {sealing?.masternodes?.slice(0, 50).map((m) => (
                    <tr key={m.address} className="hover:bg-[var(--bg-hover)]">
                      <td className="px-4 py-3 text-sm font-mono text-[var(--text-primary)]">
                        {m.xdcAddress.slice(0, 12)}...{m.xdcAddress.slice(-8)}
                      </td>
                      <td className="px-4 py-3 text-center text-sm text-[var(--text-secondary)]">
                        {m.assignedSlots}
                      </td>
                      <td className="px-4 py-3 text-center text-sm text-green-500">
                        {m.sealedSlots}
                      </td>
                      <td className="px-4 py-3 text-center">
                        {m.missedSlots > 0 ? (
                          <span className="text-sm text-red-500">{m.missedSlots}</span>
                        ) : (
                          <span className="text-sm text-green-500">-</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        {m.sealRate != null ? (
                          <div className="flex items-center justify-center gap-2">
                            <div className="w-16 h-2 bg-[var(--bg-hover)] rounded-full overflow-hidden">
                              <div
                                className={`h-full rounded-full ${
                                  m.sealRate >= 80 ? 'bg-green-500' : m.sealRate >= 50 ? 'bg-yellow-500' : 'bg-red-500'
                                }`}
                                style={{ width: `${m.sealRate}%` }}
                              />
                            </div>
                            <span className={`text-sm font-medium ${getScoreColor(m.sealRate)}`}>
                              {m.sealRate.toFixed(0)}%
                            </span>
                          </div>
                        ) : (
                          <span className="text-sm text-[var(--text-muted)]">-</span>
                        )}
                      </td>
                    </tr>
                  ))}
                  {(!sealing || sealing.masternodes.length === 0) && (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-[var(--text-muted)]">
                        No sealing accountability data yet. Stats are computed at epoch rollover by the backfill job.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

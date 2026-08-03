'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import DashboardLayout from '@/components/DashboardLayout';
import { useWebSocket } from '@/lib/hooks/useWebSocket';
import type { WarRoomState } from '@/services/consensus-war-room';
import EpochTimeline from '@/components/war-room/EpochTimeline';
import ParticipationGauge from '@/components/war-room/ParticipationGauge';
import QcVoteMatrix from '@/components/war-room/QcVoteMatrix';
import ValidatorReadiness from '@/components/war-room/ValidatorReadiness';
import HealthTrendChart from '@/components/war-room/HealthTrendChart';
import { Swords, RefreshCw, AlertTriangle, CheckCircle2, Radio, Split } from 'lucide-react';

const REFRESH_MS = 15000;

// #896: 'unknown' — a majority of the health score's design weight is
// unmeasured — gets its own neutral style, never a fabricated green/yellow/red.
const HEALTH_STYLES = {
  green: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30',
  yellow: 'text-amber-400 bg-amber-500/10 border-amber-500/30',
  red: 'text-red-400 bg-red-500/10 border-red-500/30',
  unknown: 'text-[var(--text-secondary)] bg-white/5 border-white/10',
} as const;

export default function WarRoomPage() {
  const [state, setState] = useState<WarRoomState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const { consensus: live, connected, subscribe } = useWebSocket();

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/consensus/war-room', { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || `HTTP ${res.status}`);
      setState(json.data);
      setError(null);
      setLastUpdated(new Date());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (connected) subscribe(['consensus']);
  }, [connected, subscribe]);

  const health = state?.health;
  const healthStyle = health ? HEALTH_STYLES[health.status] : HEALTH_STYLES.red;

  return (
    <DashboardLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)]">
              <Swords className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-[var(--text-primary)]">Consensus War Room</h1>
              <p className="text-sm text-[var(--text-secondary)]">
                Live XDPoS 2.0 operations — epochs, quorum certificates, validators
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <span
              className={`flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full border ${
                connected
                  ? 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10'
                  : 'text-[var(--text-secondary)] border-white/10 bg-white/5'
              }`}
            >
              <Radio className="w-3.5 h-3.5" />
              {connected ? 'Live' : 'Polling'}
            </span>
            {health && health.status !== 'unknown' && health.overallScore !== null && (
              <span className={`text-xs px-2.5 py-1 rounded-full border font-medium ${healthStyle}`}>
                Health {health.overallScore}/100 · {health.status.toUpperCase()}
              </span>
            )}
            {health && health.status === 'unknown' && (
              <span className={`text-xs px-2.5 py-1 rounded-full border font-medium ${healthStyle}`}>
                Health unmeasured
              </span>
            )}
            <button
              onClick={load}
              className="p-2 rounded-nav bg-white/5 hover:bg-white/10 border border-white/10 transition-colors"
              title="Refresh"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {error && !state && (
          <div className="card-xdc border border-red-500/30 bg-red-500/5">
            <div className="flex items-center gap-3">
              <AlertTriangle className="w-5 h-5 text-red-400" />
              <div>
                <p className="text-sm font-medium text-[var(--text-primary)]">War room data unavailable</p>
                <p className="text-xs text-[var(--text-secondary)] mt-0.5">{error}</p>
              </div>
            </div>
          </div>
        )}

        {state && (
          <>
            {/* Live strip */}
            {live?.blockNumber && (
              <div className="card-xdc !py-3 flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
                <span className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                  Block <span className="font-mono-nums font-bold">{live.blockNumber.toLocaleString()}</span>
                </span>
                <span className="text-[var(--text-secondary)]">
                  Epoch {live.epoch} · block {live.blocksInEpoch}/900
                </span>
                {live.qcValid !== null && (
                  <span className={live.qcValid ? 'text-emerald-400' : 'text-red-400'}>
                    QC {live.qcValid ? 'valid' : 'INVALID'} ({live.qcSignatures ?? 0} sigs)
                  </span>
                )}
                {live.voteParticipationPercent !== null && (
                  <span className="text-[var(--text-secondary)]">
                    participation {Number(live.voteParticipationPercent).toFixed(1)}%
                  </span>
                )}
                {live.gapBlockDetected && (
                  <span className="text-amber-400 font-medium">gap block detected</span>
                )}
              </div>
            )}

            {/* Epoch timeline */}
            <div className="card-xdc">
              <EpochTimeline epoch={state.epoch} />
            </div>

            {/* QC + Participation + Health trend */}
            <div className="grid lg:grid-cols-3 gap-6">
              <div className="card-xdc">
                <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-4">
                  Participation
                </h2>
                <ParticipationGauge percent={state.health.participationPercent} />
                <div className="grid grid-cols-2 gap-3 mt-4 text-center">
                  <div className="p-3 rounded-nav bg-white/5">
                    <div className="text-base font-bold font-mono-nums">
                      {state.qc.signatureCount}/{state.qc.thresholdRequired}
                    </div>
                    <div className="text-xs text-[var(--text-secondary)]">QC signatures</div>
                  </div>
                  <div className="p-3 rounded-nav bg-white/5">
                    <div className="text-base font-bold font-mono-nums">{state.qc.qcRatePercent}%</div>
                    <div className="text-xs text-[var(--text-secondary)]">QC rate (1h)</div>
                  </div>
                </div>
              </div>

              <div className="card-xdc lg:col-span-2">
                <div className="flex items-center justify-between mb-4">
                  <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide">
                    Consensus Health (24h)
                  </h2>
                  <span
                    className={`text-xs font-medium ${
                      state.health.trend.direction === 'improving'
                        ? 'text-emerald-400'
                        : state.health.trend.direction === 'declining'
                          ? 'text-red-400'
                          : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    {/* #896: trend.measured is false (no fabricated "stable")
                        when skynet.consensus_health has no writer — show that
                        honestly instead of a direction/change that isn't real. */}
                    {state.health.trend.measured
                      ? `${state.health.trend.direction} ${
                          state.health.trend.change !== 0
                            ? `(${state.health.trend.change! > 0 ? '+' : ''}${state.health.trend.change})`
                            : ''
                        }`
                      : 'unmeasured'}
                  </span>
                </div>
                <HealthTrendChart health={state.health} />
                <div className="grid grid-cols-3 gap-3 mt-2 text-center">
                  <div className="p-2.5 rounded-nav bg-white/5">
                    <div className="text-base font-bold font-mono-nums">{state.health.qcValidityPercent}%</div>
                    <div className="text-xs text-[var(--text-secondary)]">QC validity</div>
                  </div>
                  <div className="p-2.5 rounded-nav bg-white/5">
                    <div className="text-base font-bold font-mono-nums">{state.health.gapRatePercent}%</div>
                    <div className="text-xs text-[var(--text-secondary)]">Gap rate</div>
                  </div>
                  <div className="p-2.5 rounded-nav bg-white/5">
                    <div className="text-base font-bold font-mono-nums">{state.qc.avgTimeToQcMs}ms</div>
                    <div className="text-xs text-[var(--text-secondary)]">Avg time-to-QC</div>
                  </div>
                </div>
              </div>
            </div>

            {/* Vote matrix + Readiness */}
            <div className="grid lg:grid-cols-2 gap-6">
              <div className="card-xdc">
                <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-4">
                  QC Vote Matrix — recent blocks
                </h2>
                <QcVoteMatrix qc={state.qc} validators={state.readiness.topValidators} />
              </div>
              <div className="card-xdc">
                <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-4">
                  Validator Readiness — epoch {state.epoch.currentEpoch}
                </h2>
                <ValidatorReadiness readiness={state.readiness} />
              </div>
            </div>

            {/* Gaps + Forks */}
            <div className="grid lg:grid-cols-2 gap-6">
              <div className="card-xdc">
                <div className="flex items-center justify-between mb-4">
                  <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide">
                    Gap Blocks (24h)
                  </h2>
                  <span className={`text-sm font-bold font-mono-nums ${state.gaps.count24h > 0 ? 'text-amber-400' : 'text-emerald-400'}`}>
                    {state.gaps.count24h}
                  </span>
                </div>
                {state.gaps.recent.length > 0 ? (
                  <div className="space-y-2">
                    {state.gaps.recent.slice(0, 6).map((g) => (
                      <div key={g.blockNumber} className="flex items-center justify-between text-sm p-2.5 rounded-nav bg-white/[0.03]">
                        <span className="font-mono-nums">#{g.blockNumber.toLocaleString()}</span>
                        <span className="text-xs text-[var(--text-secondary)]">{g.gapType.replace('_', ' ')}</span>
                        <Link
                          href={`/validator/${g.expectedProducer}/scorecard`}
                          className="font-mono text-xs text-[var(--accent-blue)] hover:underline"
                        >
                          {g.expectedProducerXdc.slice(0, 10)}…
                        </Link>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                    No gap blocks recorded in the last 24 hours.
                  </div>
                )}
                {state.gaps.topOffenders.length > 0 && (
                  <div className="mt-4 pt-4 border-t border-white/5">
                    <div className="text-xs text-[var(--text-secondary)] uppercase tracking-wide mb-2">
                      Top offenders
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {state.gaps.topOffenders.slice(0, 5).map((o) => (
                        <Link
                          key={o.address}
                          href={`/validator/${o.address}/scorecard`}
                          className="text-xs font-mono px-2.5 py-1 rounded-full bg-red-500/10 text-red-400 hover:bg-red-500/20 transition-colors"
                        >
                          {o.xdcAddress.slice(0, 10)}… · {o.missedCount}
                        </Link>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="card-xdc">
                <div className="flex items-center gap-2 mb-4">
                  <Split className="w-4 h-4 text-[var(--accent-blue)]" />
                  <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide">
                    Fork Status
                  </h2>
                </div>
                {state.fork.activeForks === 0 ? (
                  <div className="flex items-center gap-3 p-4 rounded-nav bg-emerald-500/5 border border-emerald-500/20">
                    <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                    <div>
                      <p className="text-sm font-medium text-[var(--text-primary)]">No active forks</p>
                      <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                        Block-hash divergence detector reports a single canonical chain.
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {state.fork.recentForkIncidents.map((f) => (
                      <div key={f.id} className="p-3 rounded-nav bg-red-500/5 border border-red-500/20">
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-medium text-red-400">{f.title}</span>
                          <span className="text-xs text-[var(--text-secondary)]">{f.severity}</span>
                        </div>
                        <div className="text-xs text-[var(--text-secondary)] mt-1">
                          {new Date(f.detectedAt).toLocaleString()} · {f.status}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Data availability footer */}
            <div className="text-xs text-[var(--text-secondary)] flex flex-wrap items-center gap-x-4 gap-y-1 pb-2">
              <span>Updated {lastUpdated?.toLocaleTimeString() ?? '—'}</span>
              {!state.dataAvailability.qcMetrics && <span>· QC metrics: awaiting collector</span>}
              {!state.dataAvailability.validatorPerformance && <span>· validator performance: awaiting collector</span>}
              {!state.dataAvailability.consensusHealth && <span>· health history: awaiting snapshots</span>}
            </div>
          </>
        )}

        {loading && !state && !error && (
          <div className="card-xdc animate-pulse h-48" />
        )}
      </div>
    </DashboardLayout>
  );
}

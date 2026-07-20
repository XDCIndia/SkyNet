import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, Award, Server, ShieldCheck, Globe2, Coins, Activity } from 'lucide-react';
import { getValidatorScorecard, getValidatorHistory, normalizeValidatorAddress } from '@/services/validator-score';
import { GRADE_COLORS, scoreGrade } from '@/lib/score-grades';
import { truncateAddress } from '@/lib/ui-utils';
import ScoreRing from '@/components/scorecard/ScoreRing';
import PerformanceRadar from '@/components/scorecard/PerformanceRadar';
import SecurityFindings from '@/components/scorecard/SecurityFindings';
import EconomicsPanel from '@/components/scorecard/EconomicsPanel';
import ShareButtons from '@/components/scorecard/ShareButtons';
import ScoreTrendChart from '@/components/scorecard/ScoreTrendChart';

export const revalidate = 60;

interface PageProps {
  params: Promise<{ address: string }>;
}

const STATUS_STYLES: Record<string, string> = {
  active: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30',
  standby: 'text-amber-400 bg-amber-500/10 border-amber-500/30',
  penalized: 'text-red-400 bg-red-500/10 border-red-500/30',
};

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { address } = await params;
  const scorecard = await getValidatorScorecard(address).catch(() => null);

  if (!scorecard) {
    return { title: 'Validator Not Found | XDC SkyNet' };
  }

  const title = `Validator ${truncateAddress(scorecard.xdcAddress, 8, 6)} — Score ${Math.round(scorecard.composite)}/100 (${scorecard.grade}) | XDC SkyNet`;
  const description = `Public scorecard for XDC validator ${truncateAddress(scorecard.xdcAddress, 10, 8)}: composite score ${Math.round(scorecard.composite)}/100 (Grade ${scorecard.grade}), status ${scorecard.status}, stake ${scorecard.stake ?? '0'} XDC. Performance, infrastructure, security, decentralization and economics — by XDC SkyNet.`;

  return {
    title,
    description,
    openGraph: {
      title,
      description,
      type: 'website',
      siteName: 'XDC SkyNet',
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
    },
  };
}

function ComponentBar({
  label,
  icon: Icon,
  score,
  weight,
  available,
}: {
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  score: number | null;
  weight: number;
  available: boolean;
}) {
  const pct = available && score !== null ? Math.round(score) : null;
  const color = pct === null ? '#64748B' : GRADE_COLORS[scoreGrade(pct)];

  return (
    <div className="flex items-center gap-3">
      <Icon className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between text-xs mb-1">
          <span className="text-[var(--text-secondary)]">
            {label} <span className="opacity-60">({Math.round(weight * 100)}%)</span>
          </span>
          <span className="font-mono-nums" style={{ color }}>
            {pct === null ? 'N/A' : `${pct}/100`}
          </span>
        </div>
        <div className="h-1.5 rounded-full bg-white/5 overflow-hidden">
          <div
            className="h-full rounded-full transition-all"
            style={{ width: `${pct ?? 0}%`, backgroundColor: color }}
          />
        </div>
      </div>
    </div>
  );
}

export default async function ValidatorScorecardPage({ params }: PageProps) {
  const { address } = await params;

  if (!normalizeValidatorAddress(address)) {
    notFound();
  }

  let scorecard = null;
  let fetchError: string | null = null;
  try {
    scorecard = await getValidatorScorecard(address);
  } catch (e) {
    fetchError = (e as Error).message;
  }

  const history = await getValidatorHistory(address, 30).catch(() => []);

  if (fetchError) {
    return (
      <div className="min-h-screen bg-[var(--bg-primary)] text-[var(--text-primary)] flex items-center justify-center">
        <div className="card-xdc max-w-md text-center space-y-3">
          <h1 className="text-lg font-semibold">Scorecard temporarily unavailable</h1>
          <p className="text-sm text-[var(--text-secondary)]">
            Could not reach the XDC network to load validator data. This is usually
            public-RPC rate limiting — retry in a minute.
          </p>
          <p className="text-xs text-[var(--text-secondary)] font-mono">{fetchError}</p>
        </div>
      </div>
    );
  }

  if (!scorecard) {
    notFound();
  }

  const { components } = scorecard;
  const perf = components.performance.breakdown;
  const gradeColor = GRADE_COLORS[scorecard.grade];

  return (
    <div className="min-h-screen bg-[var(--bg-primary)] text-[var(--text-primary)]">
      <div className="max-w-6xl mx-auto px-4 lg:px-8 py-8 space-y-6">
        {/* Top bar */}
        <div className="flex items-center justify-between">
          <Link
            href="/explorer"
            className="flex items-center gap-2 text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            Explorer
          </Link>
          <span className="text-xs text-[var(--text-secondary)]">
            Public scorecard · XDC SkyNet
          </span>
        </div>

        {/* Hero */}
        <div className="card-xdc">
          <div className="grid gap-6 lg:grid-cols-[auto_minmax(0,1fr)_auto] lg:items-center">
            <div className="flex justify-center lg:justify-start">
              <ScoreRing score={scorecard.composite} />
            </div>
            <div className="min-w-0 text-center lg:text-left space-y-3">
              <div className="flex flex-wrap items-center justify-center lg:justify-start gap-3">
                <h1 className="text-lg font-bold font-mono">
                  {truncateAddress(scorecard.xdcAddress, 12, 10)}
                </h1>
                <span
                  className={`px-2.5 py-1 rounded-full text-xs font-medium border ${STATUS_STYLES[scorecard.status] || ''}`}
                >
                  {scorecard.status.toUpperCase()}
                </span>
                {scorecard.monitored && (
                  <span className="px-2.5 py-1 rounded-full text-xs font-medium border text-[var(--accent-blue)] bg-[var(--accent-blue)]/10 border-[var(--accent-blue)]/30">
                    MONITORED
                  </span>
                )}
              </div>
              <p className="font-mono text-xs text-[var(--text-secondary)] break-all">{scorecard.xdcAddress}</p>
              <div className="flex flex-wrap justify-center lg:justify-start gap-2">
                {scorecard.rank !== null && (
                  <span className="px-3 py-1.5 rounded-lg bg-white/5 text-xs">
                    Stake rank <span className="font-bold font-mono-nums">#{scorecard.rank}</span>
                  </span>
                )}
                {scorecard.stake && (
                  <span className="px-3 py-1.5 rounded-lg bg-white/5 text-xs">
                    <span className="font-bold font-mono-nums">{scorecard.stake}</span> XDC staked
                  </span>
                )}
                {scorecard.ownerXdc && (
                  <span className="px-3 py-1.5 rounded-lg bg-white/5 text-xs font-mono">
                    Owner {truncateAddress(scorecard.ownerXdc, 8, 6)}
                  </span>
                )}
              </div>
            </div>
            <div className="flex justify-center lg:justify-end lg:max-w-[220px]">
              <ShareButtons xdcAddress={scorecard.xdcAddress} composite={scorecard.composite} status={scorecard.status} />
            </div>
          </div>
        </div>

        {/* Breakdown + Performance */}
        <div className="grid lg:grid-cols-2 gap-6">
          <div className="card-xdc">
            <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-4">
              Score Breakdown
            </h2>
            <div className="space-y-4">
              <ComponentBar label="Performance" icon={Activity} score={components.performance.score} weight={components.performance.weight} available={components.performance.available} />
              <ComponentBar label="Infrastructure" icon={Server} score={components.infrastructure.score} weight={components.infrastructure.weight} available={components.infrastructure.available} />
              <ComponentBar label="Security" icon={ShieldCheck} score={components.security.score} weight={components.security.weight} available={components.security.available} />
              <ComponentBar label="Decentralization" icon={Globe2} score={components.decentralization.score} weight={components.decentralization.weight} available={components.decentralization.available} />
              <ComponentBar label="Economics" icon={Coins} score={components.economics.score} weight={components.economics.weight} available={components.economics.available} />
            </div>
            {!scorecard.monitored && (
              <p className="mt-4 text-xs text-[var(--text-secondary)] border-t border-white/5 pt-4">
                Not monitored by SkyNet — infrastructure, security and decentralization are
                excluded and the score is renormalized. Register the node for a complete scorecard.
              </p>
            )}
          </div>

          <div className="card-xdc">
            <div className="flex items-center gap-2 mb-4">
              <Award className="w-4 h-4 text-[var(--accent-blue)]" />
              <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide">
                Consensus Performance
              </h2>
              {components.performance.available && (
                <span className="text-xs text-[var(--text-secondary)]">
                  · last {perf.epochsAnalyzed} epoch{perf.epochsAnalyzed === 1 ? '' : 's'}
                </span>
              )}
            </div>
            {components.performance.available ? (
              <div className="grid sm:grid-cols-2 gap-4 items-center">
                <PerformanceRadar
                  uptime={perf.uptimePercent}
                  blockProduction={perf.blockProductionRate}
                  voteParticipation={perf.voteParticipationPercent}
                  qcContribution={perf.qcContributionPercent}
                />
                <div className="grid grid-cols-2 gap-3 text-center">
                  <div className="p-3 rounded-lg bg-white/5">
                    <div className="text-lg font-bold font-mono-nums">{perf.uptimePercent}%</div>
                    <div className="text-xs text-[var(--text-secondary)]">Uptime</div>
                  </div>
                  <div className="p-3 rounded-lg bg-white/5">
                    <div className="text-lg font-bold font-mono-nums">{perf.blockProductionRate}%</div>
                    <div className="text-xs text-[var(--text-secondary)]">Blocks</div>
                  </div>
                  <div className="p-3 rounded-lg bg-white/5">
                    <div className="text-lg font-bold font-mono-nums">{perf.voteParticipationPercent}%</div>
                    <div className="text-xs text-[var(--text-secondary)]">Votes</div>
                  </div>
                  <div className="p-3 rounded-lg bg-white/5">
                    <div className="text-lg font-bold font-mono-nums text-red-400">{perf.missedBlocks}</div>
                    <div className="text-xs text-[var(--text-secondary)]">Missed</div>
                  </div>
                </div>
              </div>
            ) : (
              <p className="text-sm text-[var(--text-secondary)]">
                No consensus performance history recorded for this validator yet.
              </p>
            )}
          </div>
        </div>

        {/* History */}
        <div className="card-xdc">
          <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-4">
            30-Day Trend
          </h2>
          <ScoreTrendChart points={history ?? []} />
        </div>

        {/* Security + Economics */}
        <div className="grid md:grid-cols-2 gap-6">
          <div className="card-xdc">
            <div className="flex items-center gap-2 mb-4">
              <ShieldCheck className="w-4 h-4 text-[var(--accent-blue)]" />
              <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide">
                Security Posture
              </h2>
            </div>
            <SecurityFindings
              monitored={components.security.available}
              securityScore={components.security.breakdown.securityScore}
              issues={components.security.breakdown.issues}
            />
          </div>
          <div className="card-xdc">
            <div className="flex items-center gap-2 mb-4">
              <Coins className="w-4 h-4 text-[var(--accent-blue)]" />
              <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide">
                Economics
              </h2>
            </div>
            <EconomicsPanel economics={components.economics.breakdown} rank={scorecard.rank} address={scorecard.address} />
          </div>
        </div>

        {/* Footer */}
        <div className="text-center text-xs text-[var(--text-secondary)] pb-4">
          Generated {new Date(scorecard.generatedAt).toLocaleString()} · Grade{' '}
          <span style={{ color: gradeColor }} className="font-semibold">{scorecard.grade}</span> ·
          Powered by XDC SkyNet — Mission Control for XDC Network
        </div>
      </div>
    </div>
  );
}

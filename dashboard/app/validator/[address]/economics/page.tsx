import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, Coins, TrendingUp, TrendingDown, AlertTriangle, Wallet, Percent, History, ShieldAlert } from 'lucide-react';
import { getValidatorEconomics, normalizeAddress } from '@/lib/masternode-rewards';
import { truncateAddress, formatNumber, toXdcAddress } from '@/lib/ui-utils';
import TaxExportButton from '@/components/economics/TaxExportButton';

export const revalidate = 120;

interface PageProps {
  params: Promise<{ address: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { address } = await params;
  const economics = await getValidatorEconomics(address).catch(() => null);
  if (!economics) return { title: 'Validator Economics | XDC SkyNet' };

  return {
    title: `Economics ${truncateAddress(economics.xdcAddress, 8, 6)} — APY ${economics.apy.estimatedPct ?? '—'}% | XDC SkyNet`,
    description: `On-chain economics for XDC validator ${truncateAddress(economics.xdcAddress, 10, 8)}: realized rewards, estimated APY, missed-block cost, penalty events, and reward forecast.`,
  };
}

function StatCard({
  label,
  value,
  sub,
  icon: Icon,
  tone = 'default',
}: {
  label: string;
  value: string;
  sub?: string;
  icon: React.ComponentType<{ className?: string }>;
  tone?: 'default' | 'good' | 'warn' | 'bad';
}) {
  const tones = {
    default: 'text-[var(--text-primary)]',
    good: 'text-emerald-400',
    warn: 'text-amber-400',
    bad: 'text-red-400',
  };
  return (
    <div className="p-4 rounded-lg bg-white/5">
      <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)] mb-1">
        <Icon className="w-3.5 h-3.5" />
        {label}
      </div>
      <div className={`text-2xl font-bold font-mono-nums ${tones[tone]}`}>{value}</div>
      {sub && <div className="text-xs text-[var(--text-secondary)] mt-1">{sub}</div>}
    </div>
  );
}

export default async function ValidatorEconomicsPage({ params }: PageProps) {
  const { address } = await params;

  if (!normalizeAddress(address)) {
    notFound();
  }

  let economics = null;
  let fetchError: string | null = null;
  try {
    economics = await getValidatorEconomics(address);
  } catch (e) {
    fetchError = (e as Error).message;
  }

  if (fetchError) {
    return (
      <div className="min-h-screen bg-[var(--bg-primary)] text-[var(--text-primary)] flex items-center justify-center">
        <div className="card-xdc max-w-md text-center space-y-3">
          <AlertTriangle className="w-8 h-8 text-amber-400 mx-auto" />
          <h1 className="text-lg font-semibold">Economics temporarily unavailable</h1>
          <p className="text-sm text-[var(--text-secondary)]">
            Could not reach the XDC network to load on-chain data. This is usually
            public-RPC rate limiting — retry in a minute.
          </p>
          <p className="text-xs text-[var(--text-secondary)] font-mono">{fetchError}</p>
        </div>
      </div>
    );
  }

  if (!economics) {
    notFound();
  }

  const { trailing, apy, performance, penalties, forecast, history, dataAvailability } = economics;

  return (
    <div className="min-h-screen bg-[var(--bg-primary)] text-[var(--text-primary)]">
      <div className="max-w-6xl mx-auto px-4 lg:px-8 py-8 space-y-6">
        <div className="flex items-center justify-between">
          <Link
            href={`/validator/${economics.address}/scorecard`}
            className="flex items-center gap-2 text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            Scorecard
          </Link>
          <span className="text-xs text-[var(--text-secondary)]">On-chain economics · XDC SkyNet</span>
        </div>

        {/* Hero */}
        <div className="card-xdc">
          <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                <h1 className="text-lg font-bold font-mono">
                  {truncateAddress(economics.xdcAddress, 12, 10)}
                </h1>
                <span className={`px-2.5 py-1 rounded-full text-xs font-medium border ${
                  economics.status === 'active'
                    ? 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30'
                    : economics.status === 'standby'
                      ? 'text-amber-400 bg-amber-500/10 border-amber-500/30'
                      : 'text-red-400 bg-red-500/10 border-red-500/30'
                }`}>
                  {economics.status.toUpperCase()}
                </span>
              </div>
              <p className="font-mono text-xs text-[var(--text-secondary)] break-all">{economics.xdcAddress}</p>
              <div className="flex flex-wrap gap-2">
                <span className="px-3 py-1.5 rounded-lg bg-white/5 text-xs">
                  <span className="font-bold font-mono-nums">{economics.stake}</span> XDC staked
                </span>
                {economics.coinbaseBalanceXdc !== null && (
                  <span className="px-3 py-1.5 rounded-lg bg-white/5 text-xs">
                    Balance <span className="font-bold font-mono-nums">{formatNumber(economics.coinbaseBalanceXdc, 4)}</span> XDC
                  </span>
                )}
                {economics.owner && (
                  <span className="px-3 py-1.5 rounded-lg bg-white/5 text-xs font-mono">
                    Owner {truncateAddress(toXdcAddress(economics.owner), 8, 6)}
                  </span>
                )}
              </div>
            </div>
            <div className="flex flex-col items-center justify-center p-6 rounded-2xl bg-gradient-to-br from-emerald-500/10 to-transparent border border-emerald-500/20 min-w-[180px]">
              <div className={`text-4xl font-bold font-mono-nums ${apy.estimatedPct !== null ? 'text-emerald-400' : 'text-[var(--text-secondary)]'}`}>
                {apy.estimatedPct !== null ? `${apy.estimatedPct}%` : '—'}
              </div>
              <div className="text-xs text-[var(--text-secondary)] mt-1">estimated APY</div>
              <div className="text-[10px] text-[var(--text-secondary)] mt-1">{apy.basis}</div>
            </div>
          </div>
          <p className="text-xs text-[var(--text-secondary)] mt-4 border-t border-white/5 pt-3">{apy.note}</p>
        </div>

        {/* Core stats */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard
            label={`Realized rewards (${trailing.days}d)`}
            value={dataAvailability.rewardHistory ? `${formatNumber(trailing.realizedRewardsXdc, 2)} XDC` : '—'}
            sub={dataAvailability.rewardHistory ? `${trailing.samples} samples` : 'awaiting samples'}
            icon={Coins}
            tone={trailing.realizedRewardsXdc > 0 ? 'good' : 'default'}
          />
          <StatCard
            label="Reward / epoch"
            value={trailing.rewardsPerEpochXdc !== null ? `${formatNumber(trailing.rewardsPerEpochXdc, 4)} XDC` : '—'}
            sub="trailing average"
            icon={TrendingUp}
          />
          <StatCard
            label="Coinbase balance"
            value={economics.coinbaseBalanceXdc !== null ? `${formatNumber(economics.coinbaseBalanceXdc, 2)} XDC` : '—'}
            sub="live on-chain"
            icon={Wallet}
          />
          <StatCard
            label={`Forecast (${forecast.epochsAhead} epochs)`}
            value={forecast.projectedXdc !== null ? `${formatNumber(forecast.projectedXdc, 2)} XDC` : '—'}
            sub={`≈ ${Math.round(forecast.epochsAhead / 48)} day(s)`}
            icon={Percent}
          />
        </div>

        {/* Costs + penalties */}
        <div className="grid md:grid-cols-2 gap-6">
          <div className="card-xdc">
            <div className="flex items-center gap-2 mb-4">
              <TrendingDown className="w-4 h-4 text-amber-400" />
              <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide">
                Missed-Block Cost
              </h2>
            </div>
            {dataAvailability.performance ? (
              <div className="space-y-3">
                <div className="flex justify-between text-sm">
                  <span className="text-[var(--text-secondary)]">Blocks produced ({performance.epochsAnalyzed} epochs)</span>
                  <span className="font-mono-nums">{performance.blocksProduced}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-[var(--text-secondary)]">Blocks missed</span>
                  <span className="font-mono-nums text-red-400">{performance.blocksMissed}</span>
                </div>
                <div className="flex justify-between text-sm border-t border-white/5 pt-3">
                  <span className="text-[var(--text-secondary)]">Estimated cost of missed blocks</span>
                  <span className="font-mono-nums text-amber-400">
                    {performance.missedBlockCostXdc !== null ? `${formatNumber(performance.missedBlockCostXdc, 4)} XDC` : '—'}
                  </span>
                </div>
              </div>
            ) : (
              <p className="text-sm text-[var(--text-secondary)]">
                No consensus performance history recorded for this validator yet.
              </p>
            )}
          </div>

          <div className="card-xdc">
            <div className="flex items-center gap-2 mb-4">
              <ShieldAlert className="w-4 h-4 text-red-400" />
              <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide">
                Penalty Events (30d)
              </h2>
            </div>
            {penalties.events30d === 0 && !penalties.currentlyPenalized ? (
              <div className="flex items-center gap-3 p-4 rounded-lg bg-emerald-500/5 border border-emerald-500/20">
                <AlertTriangle className="w-5 h-5 text-emerald-400 shrink-0" />
                <p className="text-sm text-[var(--text-primary)]">No penalty events in the last 30 days.</p>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="text-3xl font-bold font-mono-nums text-red-400">{penalties.events30d}</div>
                {penalties.currentlyPenalized && (
                  <p className="text-sm text-red-400">Currently on the penalized list — not earning rewards.</p>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Delegator note + tax export */}
        <div className="grid md:grid-cols-2 gap-6">
          <div className="card-xdc">
            <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-3">
              Delegator ROI
            </h2>
            <p className="text-sm text-[var(--text-secondary)]">{economics.delegator.note}</p>
          </div>
          <div className="card-xdc">
            <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-3">
              Tax Reporting
            </h2>
            <TaxExportButton address={economics.address} />
          </div>
        </div>

        {/* Reward history */}
        <div className="card-xdc">
          <div className="flex items-center gap-2 mb-4">
            <History className="w-4 h-4 text-[var(--accent-blue)]" />
            <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide">
              Reward Samples
            </h2>
          </div>
          {history.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-xs text-[var(--text-secondary)] border-b border-white/5">
                    <th className="text-left py-2 pr-4">Time</th>
                    <th className="text-right py-2 px-4">Epoch</th>
                    <th className="text-right py-2 px-4">Balance (XDC)</th>
                    <th className="text-right py-2 pl-4">Reward Δ (XDC)</th>
                  </tr>
                </thead>
                <tbody>
                  {history.slice(0, 20).map((s, i) => (
                    <tr key={i} className="border-b border-white/5">
                      <td className="py-2 pr-4 text-[var(--text-secondary)]">
                        {new Date(s.sampledAt).toLocaleString()}
                      </td>
                      <td className="py-2 px-4 text-right font-mono-nums">{s.epoch ?? '—'}</td>
                      <td className="py-2 px-4 text-right font-mono-nums">{formatNumber(s.balanceXdc, 2)}</td>
                      <td className={`py-2 pl-4 text-right font-mono-nums ${
                        s.rewardXdc === null ? 'text-[var(--text-secondary)]' :
                        s.rewardXdc >= 0 ? 'text-emerald-400' : 'text-red-400'
                      }`}>
                        {s.rewardXdc === null ? 'first sample' : `${s.rewardXdc >= 0 ? '+' : ''}${formatNumber(s.rewardXdc, 4)}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm text-[var(--text-secondary)]">
              No balance samples yet. Samples are recorded automatically every 30 minutes
              when this validator&apos;s economics are viewed or collected.
            </p>
          )}
        </div>

        <div className="text-center text-xs text-[var(--text-secondary)] pb-4">
          Generated {new Date(economics.generatedAt).toLocaleString()} · rewards derived on-chain from coinbase balance deltas · XDC SkyNet
        </div>
      </div>
    </div>
  );
}

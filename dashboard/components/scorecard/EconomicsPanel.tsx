import Link from 'next/link';
import { TrendingUp, TrendingDown, Minus, Coins, ArrowRight } from 'lucide-react';
import { formatNumber } from '@/lib/ui-utils';
import type { EconomicsBreakdown } from '@/services/validator-score';

interface EconomicsPanelProps {
  economics: EconomicsBreakdown;
  rank: number | null;
  address?: string;
}

export default function EconomicsPanel({ economics, rank, address }: EconomicsPanelProps) {
  const trend = economics.stakeTrend30dPct;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-4">
        <div className="p-4 rounded-lg bg-white/5">
          <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)] mb-1">
            <Coins className="w-3.5 h-3.5" />
            Total Stake
          </div>
          <div className="text-xl font-bold font-mono-nums text-[var(--text-primary)]">
            {formatNumber(economics.stakeXdc, 0)} XDC
          </div>
          {rank !== null && (
            <div className="text-xs text-[var(--text-secondary)] mt-1">Rank #{rank} by stake</div>
          )}
        </div>

        <div className="p-4 rounded-lg bg-white/5">
          <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)] mb-1">
            {trend === null ? (
              <Minus className="w-3.5 h-3.5" />
            ) : trend >= 0 ? (
              <TrendingUp className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <TrendingDown className="w-3.5 h-3.5 text-red-400" />
            )}
            30d Stake Trend
          </div>
          <div
            className={`text-xl font-bold font-mono-nums ${
              trend === null
                ? 'text-[var(--text-secondary)]'
                : trend >= 0
                  ? 'text-emerald-400'
                  : 'text-red-400'
            }`}
          >
            {trend === null ? '—' : `${trend >= 0 ? '+' : ''}${trend}%`}
          </div>
          <div className="text-xs text-[var(--text-secondary)] mt-1">
            Stake percentile: {Math.round(economics.stakePercentile)}th
          </div>
        </div>
      </div>

      {address && (
        <Link
          href={`/validator/${address}/economics`}
          className="flex items-center justify-center gap-2 p-3 rounded-lg bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] hover:bg-[var(--accent-blue)]/20 transition-colors text-sm font-medium"
        >
          View full economics
          <ArrowRight className="w-4 h-4" />
        </Link>
      )}

      <div className="p-4 rounded-lg border border-dashed border-white/15 bg-white/[0.02]">
        <p className="text-xs text-[var(--text-secondary)]">
          Commission and delegator APY are not exposed by the XDC validator contract reads currently available.
        </p>
      </div>
    </div>
  );
}

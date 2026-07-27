import { TrendingUp, TrendingDown, Minus, Coins } from 'lucide-react';
import { formatNumber } from '@/lib/ui-utils';
import type { EconomicsBreakdown } from '@/services/validator-score';

interface EconomicsPanelProps {
  economics: EconomicsBreakdown;
  rank: number | null;
}

export default function EconomicsPanel({ economics, rank }: EconomicsPanelProps) {
  const trend = economics.stakeTrend30dPct;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-4">
        <div className="p-4 rounded-xl bg-white/5">
          <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)] mb-1">
            <Coins className="w-3.5 h-3.5" />
            Total Stake
          </div>
          <div className="text-2xl font-medium font-mono-nums text-[var(--text-primary)]">
            {formatNumber(economics.stakeXdc, 0)} XDC
          </div>
          {rank !== null && (
            <div className="text-xs text-[var(--text-secondary)] mt-1">Rank #{rank} by stake</div>
          )}
        </div>

        <div className="p-4 rounded-xl bg-white/5">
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
            className={`text-2xl font-medium font-mono-nums ${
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

      <div className="p-4 rounded-xl border border-dashed border-white/15 bg-white/[0.02]">
        <p className="text-xs text-[var(--text-secondary)]">
          Commission, delegator APY, and reward forecasting arrive with the Economic Health Layer.
        </p>
      </div>
    </div>
  );
}

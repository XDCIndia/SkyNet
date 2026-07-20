'use client';

import type { WarRoomEpoch } from '@/services/consensus-war-room';

const EPOCH_LENGTH = 900;

function formatCountdown(seconds: number): string {
  if (seconds <= 0) return 'now';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

export default function EpochTimeline({ epoch }: { epoch: WarRoomEpoch }) {
  const progress = Math.min(100, (epoch.blocksInEpoch / EPOCH_LENGTH) * 100);
  const gapStartPct = ((epoch.gapStartBlock - epoch.epochStartBlock) / EPOCH_LENGTH) * 100;
  const gapEndPct = ((epoch.gapEndBlock - epoch.epochStartBlock) / EPOCH_LENGTH) * 100;
  const gapWidth = Math.max(0.6, gapEndPct - gapStartPct);

  return (
    <div className="space-y-4">
      <div className="flex items-end justify-between">
        <div>
          <div className="text-xs text-[var(--text-secondary)] uppercase tracking-wide">Current Epoch</div>
          <div className="text-2xl font-medium font-mono-nums text-[var(--text-primary)]">
            #{epoch.currentEpoch}
          </div>
        </div>
        <div className="text-right">
          <div className="text-xs text-[var(--text-secondary)]">Next epoch in</div>
          <div className="text-2xl font-medium font-mono-nums text-[var(--accent-blue)]">
            {formatCountdown(epoch.secondsToNextEpoch)}
          </div>
        </div>
      </div>

      {/* Timeline bar */}
      <div>
        <div className="relative h-4 rounded-full bg-white/5 overflow-hidden">
          {/* Gap period marker */}
          <div
            className="absolute top-0 bottom-0 bg-amber-500/30 border-x border-amber-500/50"
            style={{ left: `${gapStartPct}%`, width: `${gapWidth}%` }}
            title="Gap period (no block production)"
          />
          {/* Progress */}
          <div
            className="absolute top-0 bottom-0 left-0 bg-gradient-to-r from-[var(--accent-blue)] to-emerald-400 transition-all duration-1000"
            style={{ width: `${progress}%` }}
          />
        </div>
        <div className="flex justify-between mt-1.5 text-xs text-[var(--text-secondary)] font-mono-nums">
          <span>{epoch.epochStartBlock}</span>
          <span className="text-amber-400">gap period</span>
          <span>{epoch.epochEndBlock}</span>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
        <div className="p-3 rounded-xl bg-white/5">
          <div className="text-base font-medium font-mono-nums">{epoch.currentBlock.toLocaleString()}</div>
          <div className="text-xs text-[var(--text-secondary)]">Current block</div>
        </div>
        <div className="p-3 rounded-xl bg-white/5">
          <div className="text-base font-medium font-mono-nums">{epoch.blocksInEpoch}<span className="text-sm text-[var(--text-secondary)]">/900</span></div>
          <div className="text-xs text-[var(--text-secondary)]">Blocks in epoch</div>
        </div>
        <div className="p-3 rounded-xl bg-white/5">
          <div className="text-base font-medium font-mono-nums">{epoch.avgBlockTimeSec}s</div>
          <div className="text-xs text-[var(--text-secondary)]">Avg block time</div>
        </div>
        <div className={`p-3 rounded-xl ${epoch.isGapPeriod ? 'bg-amber-500/15 border border-amber-500/30' : 'bg-white/5'}`}>
          <div className={`text-base font-medium ${epoch.isGapPeriod ? 'text-amber-400' : 'font-mono-nums'}`}>
            {epoch.isGapPeriod ? 'GAP PERIOD' : epoch.isApproachingBoundary ? 'BOUNDARY SOON' : 'NORMAL'}
          </div>
          <div className="text-xs text-[var(--text-secondary)]">Phase</div>
        </div>
      </div>
    </div>
  );
}

'use client';

import { useEffect, useState } from 'react';
import { TrendingUp, TrendingDown, Minus, Target } from 'lucide-react';

interface CandidateStatus {
  address: string;
  tier: 'active' | 'standby' | 'penalized';
  epoch: number;
  rank: number;
  votes: number;
  votesToPromote: number | null;
  votesBufferAboveCutoff: number | null;
  cutoffVotes: number | null;
  trend7d: number | null;
}

/**
 * Issue #472 — "how close am I to becoming/keeping a masternode?" card.
 * Hides itself when the address has no promotion snapshot yet.
 */
export default function PromotionStatusCard({ address }: { address: string }) {
  const [status, setStatus] = useState<CandidateStatus | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const res = await fetch(`/api/v1/masternodes/${address}/promotion`);
        if (!cancelled && res.ok) {
          const json = await res.json();
          setStatus(json.data?.candidateStatus ?? null);
        }
      } catch {
        // card stays hidden
      } finally {
        if (!cancelled) setLoaded(true);
      }
    }

    load();
    const interval = setInterval(load, 5 * 60_000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [address]);

  if (!loaded || !status) return null;

  const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 0 });
  const trend = status.trend7d;

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-3 mb-5">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
          <Target className="w-5 h-5 text-[var(--accent-blue)]" />
        </div>
        <div>
          <h2 className="text-lg font-semibold text-[var(--text-primary)]">Promotion Tracker</h2>
          <p className="text-xs text-[var(--text-secondary)]">Rank vs the top-108 masternode cutoff (epoch {status.epoch})</p>
        </div>
        <div className="ml-auto">
          <span className={`px-3 py-1.5 text-sm font-semibold rounded-lg border ${
            status.tier === 'active'
              ? 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20'
              : status.tier === 'standby'
                ? 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20'
                : 'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20'
          }`}>
            Rank #{status.rank}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white/5 rounded-xl p-4 border border-white/5">
          <div className="text-[12px] uppercase text-[var(--text-secondary)] font-medium tracking-wider mb-1">Votes</div>
          <div className="text-lg font-bold font-mono-nums">{fmt(status.votes)}</div>
          <div className="text-xs text-[var(--text-tertiary)]">XDC</div>
        </div>

        <div className="bg-white/5 rounded-xl p-4 border border-white/5">
          <div className="text-[12px] uppercase text-[var(--text-secondary)] font-medium tracking-wider mb-1">Cutoff (#108)</div>
          <div className="text-lg font-bold font-mono-nums">{status.cutoffVotes !== null ? fmt(status.cutoffVotes) : '—'}</div>
          <div className="text-xs text-[var(--text-tertiary)]">XDC</div>
        </div>

        <div className="bg-white/5 rounded-xl p-4 border border-white/5">
          <div className="text-[12px] uppercase text-[var(--text-secondary)] font-medium tracking-wider mb-1">
            {status.tier === 'active' ? 'Buffer Above Cutoff' : 'Needed to Promote'}
          </div>
          <div className={`text-lg font-bold font-mono-nums ${
            status.tier === 'active' ? 'text-[var(--success)]' : 'text-[var(--warning)]'
          }`}>
            {status.tier === 'active'
              ? (status.votesBufferAboveCutoff !== null ? `+${fmt(status.votesBufferAboveCutoff)}` : '—')
              : (status.votesToPromote !== null ? `~${fmt(status.votesToPromote)}` : '—')}
          </div>
          <div className="text-xs text-[var(--text-tertiary)]">XDC</div>
        </div>

        <div className="bg-white/5 rounded-xl p-4 border border-white/5">
          <div className="text-[12px] uppercase text-[var(--text-secondary)] font-medium tracking-wider mb-1">7-Day Trend</div>
          <div className="text-lg font-bold font-mono-nums flex items-center gap-2">
            {trend === null ? (
              <span className="text-[var(--text-tertiary)]">—</span>
            ) : trend > 0 ? (
              <span className="text-[var(--success)] flex items-center gap-1"><TrendingUp className="w-4 h-4" />+{trend}</span>
            ) : trend < 0 ? (
              <span className="text-[var(--critical)] flex items-center gap-1"><TrendingDown className="w-4 h-4" />{trend}</span>
            ) : (
              <span className="text-[var(--text-secondary)] flex items-center gap-1"><Minus className="w-4 h-4" />0</span>
            )}
          </div>
          <div className="text-xs text-[var(--text-tertiary)]">ranks</div>
        </div>
      </div>
    </div>
  );
}

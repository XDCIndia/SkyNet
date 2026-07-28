'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Trophy } from 'lucide-react';

interface LeaderboardCandidate {
  address: string;
  votes: number;
  rank: number;
  isInTop108: boolean;
  status: 'active' | 'standby' | 'penalized';
  isOwn: boolean;
}

const CUTOFF_RANK = 108;

/**
 * Issue #472 — candidate leaderboard with the top-108 cutoff line and
 * operator-owned nodes highlighted.
 */
export default function PromotionLeaderboard() {
  const router = useRouter();
  const [candidates, setCandidates] = useState<LeaderboardCandidate[]>([]);
  const [cutoffVotes, setCutoffVotes] = useState<number | null>(null);
  const [epoch, setEpoch] = useState<number | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const res = await fetch('/api/v1/masternodes/leaderboard?limit=130');
        if (!cancelled && res.ok) {
          const json = await res.json();
          setCandidates(json.data?.candidates ?? []);
          setCutoffVotes(json.data?.cutoffVotes ?? null);
          setEpoch(json.data?.epoch ?? null);
        }
      } catch {
        // panel stays hidden
      } finally {
        if (!cancelled) setLoaded(true);
      }
    }

    load();
    const interval = setInterval(load, 5 * 60_000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  if (!loaded || candidates.length === 0) return null;

  const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 0 });
  const short = (addr: string) => `${addr.slice(0, 8)}…${addr.slice(-6)}`;

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-3 mb-5">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
          <Trophy className="w-5 h-5 text-[var(--accent-blue)]" />
        </div>
        <div>
          <h2 className="text-lg font-semibold text-[var(--text-primary)]">Promotion Leaderboard</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Candidates by staked votes{epoch !== null ? ` (epoch ${epoch})` : ''}
            {cutoffVotes !== null ? ` — cutoff at ${fmt(cutoffVotes)} XDC` : ''}
          </p>
        </div>
      </div>

      <div className="space-y-1">
        {candidates.map((c) => (
          <div key={c.address}>
            {/* Cutoff divider between rank 108 and 109 */}
            {c.rank === CUTOFF_RANK + 1 && (
              <div className="flex items-center gap-2 my-2">
                <div className="flex-1 border-t border-dashed border-[var(--warning)]/40" />
                <span className="text-[10px] uppercase font-bold text-[var(--warning)] tracking-wider">
                  Top-{CUTOFF_RANK} cutoff
                </span>
                <div className="flex-1 border-t border-dashed border-[var(--warning)]/40" />
              </div>
            )}
            <button
              onClick={() => router.push(`/masternodes/${c.address}`)}
              className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm transition-colors text-left ${
                c.isOwn
                  ? 'bg-[var(--accent-blue)]/10 border border-[var(--accent-blue)]/30 hover:bg-[var(--accent-blue)]/20'
                  : 'hover:bg-white/5 border border-transparent'
              }`}
            >
              <span className={`w-10 text-right font-mono font-semibold ${
                c.rank <= CUTOFF_RANK ? 'text-[var(--success)]' : 'text-[var(--text-tertiary)]'
              }`}>
                #{c.rank}
              </span>
              <span className="flex-1 font-mono text-xs truncate">
                {short(c.address)}
                {c.isOwn && (
                  <span className="ml-2 px-1.5 py-0.5 text-[10px] font-bold rounded bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] uppercase">
                    Your node
                  </span>
                )}
              </span>
              <span className="font-mono-nums font-semibold">{fmt(c.votes)}</span>
              <span className="text-xs text-[var(--text-tertiary)] w-10">XDC</span>
              {!c.isInTop108 && cutoffVotes !== null && (
                <span className="text-xs text-[var(--warning)] font-mono-nums w-24 text-right">
                  -{fmt(Math.max(0, cutoffVotes - c.votes))}
                </span>
              )}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

'use client';

import { useEffect, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { TrendingUp, AlertTriangle } from 'lucide-react';

interface TrackerCandidate {
  address: string;
  xdcAddress: string;
  rank: number;
  stakeXdc: number;
  tier: 'active' | 'standby' | 'penalized';
  isInMasternodeSet: boolean;
  votesToPromoteXdc: number | null;
  votesBufferAboveCutoffXdc: number | null;
  estBlocksToPromotion: number | null;
  lastSealedBlock: number | null;
  lastSealedAt: string | null;
}

interface TrackerData {
  status: 'ok' | 'stale' | 'unavailable';
  reason?: string;
  cachedAt?: string;
  epoch?: number;
  blockNumber?: number;
  setSize?: number;
  cutoff?: { rank: number; stakeXdc: number; address: string | null };
  nextEpoch?: { blocksRemaining: number; estimatedAt: string };
  sealingScan?: { depth: number; available: boolean };
  candidates?: TrackerCandidate[];
}

function truncateAddress(addr: string, start = 8, end = 4): string {
  if (!addr) return '';
  if (addr.length <= start + end + 3) return addr;
  return `${addr.slice(0, start)}...${addr.slice(-end)}`;
}

function formatXdc(n: number): string {
  return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
}

function relativeTime(iso: string | null): string {
  if (!iso) return '—';
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export default function PromotionRacePanel() {
  const router = useRouter();
  const [data, setData] = useState<TrackerData | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchData = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/masternodes/promotion-tracker');
      if (res.ok) {
        const json = await res.json();
        if (json.success) setData(json.data);
      }
    } catch (err) {
      console.error('Failed to fetch promotion tracker:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
    const interval = setInterval(fetchData, 60000);
    return () => clearInterval(interval);
  }, [fetchData]);

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-3 mb-4">
        <div className="w-10 h-10 rounded-xl bg-[rgba(245,158,11,0.1)] flex items-center justify-center text-[var(--warning)]">
          <TrendingUp className="w-5 h-5" />
        </div>
        <div>
          <h2 className="text-base font-medium text-[var(--text-primary)]">Promotion Race</h2>
          <p className="text-xs text-[var(--text-tertiary)]">Standby → masternode cutoff</p>
        </div>
      </div>

      {loading ? (
        <div className="space-y-2 animate-pulse">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-8 bg-[var(--bg-hover)] rounded-xl" />
          ))}
        </div>
      ) : !data || data.status === 'unavailable' ? (
        <div className="flex items-start gap-2 text-sm text-[var(--text-tertiary)]">
          <AlertTriangle className="w-4 h-4 mt-0.5 text-[var(--warning)] shrink-0" />
          <span>{data?.reason || 'Promotion data is temporarily unavailable.'}</span>
        </div>
      ) : (
        <>
          {data.status === 'stale' && (
            <div className="mb-3 text-xs text-[var(--warning)]">
              RPC unreachable — showing cached data
              {data.cachedAt ? ` from ${relativeTime(data.cachedAt)}` : ''}
            </div>
          )}

          {data.cutoff && (
            <div className="mb-4 pb-3 border-b border-[var(--border-input)]">
              <div className="text-sm">
                <span className="text-[var(--text-tertiary)]">Cutoff (rank {data.cutoff.rank}):</span>{' '}
                <span className="font-mono-nums font-medium">{formatXdc(data.cutoff.stakeXdc)} XDC</span>
              </div>
              {data.nextEpoch && (
                <div className="text-xs text-[var(--text-tertiary)] mt-1">
                  Next epoch in ~{data.nextEpoch.blocksRemaining.toLocaleString()} blocks
                </div>
              )}
            </div>
          )}

          <div className="space-y-1 max-h-[420px] overflow-y-auto">
            {(data.candidates || []).map((c) => (
              <div key={c.address}>
                {data.setSize && c.rank === data.setSize + 1 && (
                  <div className="flex items-center gap-2 my-2">
                    <span className="flex-1 border-t border-dashed border-[var(--warning)]/40" />
                    <span className="text-xs uppercase tracking-wide text-[var(--warning)]">cutoff</span>
                    <span className="flex-1 border-t border-dashed border-[var(--warning)]/40" />
                  </div>
                )}
                <button
                  onClick={() => router.push(`/masternodes/${c.xdcAddress}`)}
                  className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-xl hover:bg-[var(--bg-hover)] transition-colors text-left"
                  title={`${c.xdcAddress} — rank ${c.rank}`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={`text-xs font-mono w-7 shrink-0 ${c.isInMasternodeSet ? 'text-[var(--success)]' : 'text-[var(--text-tertiary)]'}`}>
                      {c.rank}
                    </span>
                    <span className="font-mono text-sm truncate">{truncateAddress(c.xdcAddress)}</span>
                  </div>
                  <div className="text-right shrink-0">
                    {c.votesToPromoteXdc !== null ? (
                      <div className="text-xs text-[var(--warning)]">needs ~{formatXdc(c.votesToPromoteXdc)} XDC</div>
                    ) : c.votesBufferAboveCutoffXdc !== null ? (
                      <div className="text-xs text-[var(--success)]">+{formatXdc(c.votesBufferAboveCutoffXdc)} XDC buffer</div>
                    ) : (
                      <div className="text-xs text-[var(--text-tertiary)]">—</div>
                    )}
                    <div className="text-xs text-[var(--text-tertiary)]">
                      {c.tier === 'active'
                        ? `sealing · ${relativeTime(c.lastSealedAt)}`
                        : c.estBlocksToPromotion !== null
                          ? `promotable next epoch`
                          : c.lastSealedAt
                            ? `last sealed ${relativeTime(c.lastSealedAt)}`
                            : 'not sealing'}
                    </div>
                  </div>
                </button>
              </div>
            ))}
            {data.candidates && data.candidates.length === 0 && (
              <div className="text-sm text-[var(--text-tertiary)]">No candidates near the cutoff.</div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

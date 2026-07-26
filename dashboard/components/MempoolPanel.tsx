'use client';

import { useEffect, useState } from 'react';
import { Waves, AlertTriangle, RefreshCw } from 'lucide-react';

interface MempoolSummary {
  open: { pending: number; stuck: number };
  outcomes24h: { mined: number; dropped: number };
  ageHistogram: Array<{ label: string; count: number }>;
  oldestStuck: Array<{ hash: string; nonce: number | null; gasPriceWei: string | null; ageSec: number }>;
  lastSampleAt: string | null;
}

const REFRESH_INTERVAL = 15000;

function formatAge(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

/** Hashes come from node RPC — validated hex server-side, truncated here for display. */
function truncateHash(hash: string): string {
  return hash.length > 18 ? `${hash.slice(0, 10)}…${hash.slice(-6)}` : hash;
}

/**
 * Mempool lifecycle panel (#492): pending/stuck counts, open-tx age
 * histogram, and oldest stuck transactions. Data comes from
 * /api/v1/mempool/summary (skynet.mempool_txs sampler). When the sampler
 * has not run yet, the panel degrades to a muted "no data" card.
 */
export default function MempoolPanel({ network = 'mainnet' }: { network?: string }) {
  const [summary, setSummary] = useState<MempoolSummary | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const res = await fetch(`/api/v1/mempool/summary?network=${network}`, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (cancelled) return;
        if (json?.success && json.data) {
          setSummary(json.data);
          setUnavailable(false);
        } else {
          setUnavailable(true);
        }
      } catch {
        if (!cancelled) setUnavailable(true);
      }
    }
    load();
    const id = setInterval(load, REFRESH_INTERVAL);
    return () => { cancelled = true; clearInterval(id); };
  }, [network]);

  if (unavailable) {
    return (
      <div className="card-xdc">
        <div className="flex items-center gap-2 mb-2">
          <Waves className="w-4 h-4 text-[var(--accent-blue)]" />
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">Mempool Monitor</h3>
        </div>
        <p className="text-xs text-[var(--text-muted)] flex items-center gap-1.5">
          <RefreshCw className="w-3 h-3" />
          Mempool data temporarily unavailable — retrying automatically.
        </p>
      </div>
    );
  }

  if (!summary) {
    return (
      <div className="card-xdc h-[180px] animate-pulse bg-white/5" aria-label="Loading mempool summary" />
    );
  }

  const maxBucket = Math.max(...summary.ageHistogram.map((b) => b.count), 1);

  return (
    <div className="card-xdc">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <Waves className="w-4 h-4 text-[var(--accent-blue)]" />
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">Mempool Monitor</h3>
        </div>
        <span className="text-[12px] text-[var(--text-muted)]">
          {summary.lastSampleAt ? `Sampled ${formatAge(Math.max(0, Math.floor((Date.now() - new Date(summary.lastSampleAt).getTime()) / 1000)))} ago` : 'No samples yet'}
        </span>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
        <div>
          <p className="text-[12px] text-[var(--text-muted)] uppercase tracking-wider">Pending</p>
          <p className="text-xl font-bold text-[var(--text-primary)] font-mono-nums">{summary.open.pending}</p>
        </div>
        <div>
          <p className="text-[12px] text-[var(--text-muted)] uppercase tracking-wider">Stuck</p>
          <p className={`text-xl font-bold font-mono-nums ${summary.open.stuck > 0 ? 'text-[var(--warning)]' : 'text-[var(--text-primary)]'}`}>
            {summary.open.stuck}
          </p>
        </div>
        <div>
          <p className="text-[12px] text-[var(--text-muted)] uppercase tracking-wider">Mined 24h</p>
          <p className="text-xl font-bold text-[var(--success)] font-mono-nums">{summary.outcomes24h.mined}</p>
        </div>
        <div>
          <p className="text-[12px] text-[var(--text-muted)] uppercase tracking-wider">Dropped 24h</p>
          <p className="text-xl font-bold text-[var(--critical)] font-mono-nums">{summary.outcomes24h.dropped}</p>
        </div>
      </div>

      <div className="mb-4">
        <p className="text-[12px] text-[var(--text-muted)] uppercase tracking-wider mb-2">Open Tx Age</p>
        <div className="flex items-end gap-2 h-[72px]">
          {summary.ageHistogram.map((bucket) => (
            <div key={bucket.label} className="flex-1 flex flex-col items-center gap-1">
              <span className="text-[11px] font-mono-nums text-[var(--text-secondary)]">{bucket.count}</span>
              <div
                className="w-full rounded-sm bg-[var(--accent-blue)] opacity-80"
                style={{ height: `${Math.max((bucket.count / maxBucket) * 48, bucket.count > 0 ? 4 : 2)}px` }}
                title={`${bucket.label}: ${bucket.count} txs`}
              />
              <span className="text-[11px] text-[var(--text-muted)]">{bucket.label}</span>
            </div>
          ))}
        </div>
      </div>

      {summary.oldestStuck.length > 0 && (
        <div>
          <p className="text-[12px] text-[var(--text-muted)] uppercase tracking-wider mb-2 flex items-center gap-1.5">
            <AlertTriangle className="w-3 h-3 text-[var(--warning)]" />
            Oldest Stuck Txs
          </p>
          <div className="space-y-1">
            {summary.oldestStuck.slice(0, 5).map((tx) => (
              <div key={tx.hash} className="flex items-center justify-between text-xs">
                <span className="font-mono text-[var(--accent-blue)]">{truncateHash(tx.hash)}</span>
                <span className="text-[var(--text-muted)]">
                  {tx.nonce !== null ? `nonce ${tx.nonce} · ` : ''}{formatAge(tx.ageSec)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

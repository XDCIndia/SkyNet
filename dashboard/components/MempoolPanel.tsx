'use client';

import { useCallback, useEffect, useState } from 'react';
import { Waves, AlertTriangle } from 'lucide-react';
import { ErrorDisplay } from './ErrorDisplay';
import { fetchJson, errorStateFromException, type ApiErrorState } from '@/lib/api-client';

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
  const [error, setError] = useState<ApiErrorState | null>(null);

  // useCallback keeps the retry handler stable so the ErrorDisplay retry
  // button can re-trigger a fetch outside the polling effect (#160).
  const load = useCallback(async () => {
    try {
      const json = await fetchJson<{ success?: boolean; data?: MempoolSummary }>(
        `/api/v1/mempool/summary?network=${network}`
      );
      if (json?.success && json.data) {
        setSummary(json.data);
        setError(null);
      } else {
        // Sampler has not run yet — not an HTTP failure, but the panel
        // should still say so instead of spinning forever (#160).
        setError({
          message: 'No mempool samples collected yet — the sampler may still be warming up.',
          code: 'NO_DATA',
          retryable: true,
        });
      }
    } catch (err) {
      setError(errorStateFromException(err));
    }
  }, [network]);

  useEffect(() => {
    load();
    const id = setInterval(load, REFRESH_INTERVAL);
    return () => clearInterval(id);
  }, [load]);

  if (error && !summary) {
    return (
      <div className="card-xdc">
        <div className="flex items-center gap-2 mb-2">
          <Waves className="w-4 h-4 text-[var(--accent-blue)]" />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Mempool Monitor</h3>
        </div>
        <ErrorDisplay
          error={error}
          compact
          onRetry={load}
          hint="Retrying automatically."
        />
      </div>
    );
  }

  if (!summary) {
    return (
      <div className="card-xdc h-[180px] animate-pulse bg-[var(--bg-hover)]" aria-label="Loading mempool summary" />
    );
  }

  const maxBucket = Math.max(...summary.ageHistogram.map((b) => b.count), 1);

  return (
    <div className="card-xdc">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <Waves className="w-4 h-4 text-[var(--accent-blue)]" />
          <h3 className="text-sm font-medium text-[var(--text-primary)]">Mempool Monitor</h3>
        </div>
        <span className="text-xs text-[var(--text-muted)]">
          {summary.lastSampleAt ? `Sampled ${formatAge(Math.max(0, Math.floor((Date.now() - new Date(summary.lastSampleAt).getTime()) / 1000)))} ago` : 'No samples yet'}
        </span>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
        <div>
          <p className="text-xs text-[var(--text-muted)] uppercase tracking-wider">Pending</p>
          <p className="text-base font-medium text-[var(--text-primary)] font-mono-nums">{summary.open.pending}</p>
        </div>
        <div>
          <p className="text-xs text-[var(--text-muted)] uppercase tracking-wider">Stuck</p>
          <p className={`text-base font-medium font-mono-nums ${summary.open.stuck > 0 ? 'text-[var(--warning)]' : 'text-[var(--text-primary)]'}`}>
            {summary.open.stuck}
          </p>
        </div>
        <div>
          <p className="text-xs text-[var(--text-muted)] uppercase tracking-wider">Mined 24h</p>
          <p className="text-base font-medium text-[var(--success)] font-mono-nums">{summary.outcomes24h.mined}</p>
        </div>
        <div>
          <p className="text-xs text-[var(--text-muted)] uppercase tracking-wider">Dropped 24h</p>
          <p className="text-base font-medium text-[var(--critical)] font-mono-nums">{summary.outcomes24h.dropped}</p>
        </div>
      </div>

      <div className="mb-4">
        <p className="text-xs text-[var(--text-muted)] uppercase tracking-wider mb-2">Open Tx Age</p>
        <div className="flex items-end gap-2 h-[72px]">
          {summary.ageHistogram.map((bucket) => (
            <div key={bucket.label} className="flex-1 flex flex-col items-center gap-1">
              <span className="text-xs font-mono-nums text-[var(--text-secondary)]">{bucket.count}</span>
              <div
                className="w-full rounded-xl bg-[var(--accent-blue)] opacity-80"
                style={{ height: `${Math.max((bucket.count / maxBucket) * 48, bucket.count > 0 ? 4 : 2)}px` }}
                title={`${bucket.label}: ${bucket.count} txs`}
              />
              <span className="text-xs text-[var(--text-muted)]">{bucket.label}</span>
            </div>
          ))}
        </div>
      </div>

      {summary.oldestStuck.length > 0 && (
        <div>
          <p className="text-xs text-[var(--text-muted)] uppercase tracking-wider mb-2 flex items-center gap-1.5">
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

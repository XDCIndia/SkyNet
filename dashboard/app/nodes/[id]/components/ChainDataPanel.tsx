'use client';

/**
 * ChainDataPanel — Issues #3/#4
 * Shows headers/bodies/receipts/state/freezer breakdown from SkyOne chain-stats data.
 */

import { useState, useEffect, useCallback } from 'react';
import { Layers, Archive, FileText, Database, HardDrive } from 'lucide-react';
import { ErrorState } from '@/components/ui/ErrorState';
import { fetchJson, errorStateFromException, type ApiErrorState } from '@/lib/api-client';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

interface ChainStats {
  headers?: number | null;
  bodies?: number | null;
  receipts?: number | null;
  stateEntries?: number | null;
  freezerBlocks?: number | null;
  chaindataSize?: number | null;
  ancientSize?: number | null;
  stateSize?: number | null;
  collectedAt?: string | null;
}

interface ChainDataPanelProps {
  nodeId: string;
  status?: {
    database?: {
      totalSize?: number;
      chaindata?: number;
      ancient?: number;
    };
    storage?: {
      chainDataSize?: number;
    };
  } | null;
}

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size.toFixed(unit >= 3 ? 1 : 0)} ${units[unit]}`;
}

function formatCount(n: number | null | undefined): string {
  if (n == null || n <= 0) return '—';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

function StatCard({
  icon: Icon,
  label,
  value,
  sub,
  color,
}: {
  icon: React.ElementType;
  label: string;
  value: string;
  sub?: string;
  color: string;
}) {
  return (
    <div className={`p-4 rounded-xl bg-[var(--bg-hover)] border border-[var(--border-subtle)] hover:border-[var(--border-input)] transition-colors`}>
      <div className="flex items-center gap-2 mb-2">
        <div className={`w-6 h-6 rounded-xl flex items-center justify-center`} style={{ background: `${color}20` }}>
          <Icon className="w-3 h-3" style={{ color }} />
        </div>
        <span className="text-xs uppercase tracking-wider font-medium text-[var(--text-muted)]">{label}</span>
      </div>
      <div className="text-base font-medium font-mono" style={{ color }}>
        {value}
      </div>
      {sub && <div className="text-xs text-[var(--text-muted)] mt-0.5">{sub}</div>}
    </div>
  );
}

export default function ChainDataPanel({ nodeId, status }: ChainDataPanelProps) {
  const [stats, setStats] = useState<ChainStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiErrorState | null>(null);

  // useCallback keeps the retry handler stable so the ErrorState retry button
  // can re-trigger a fetch outside the polling effect (#160).
  const fetchStats = useCallback(async () => {
    if (!nodeId || nodeId === 'undefined') {
      // Invalid node id — stop loading rather than spinning forever (#160).
      setLoading(false);
      return;
    }
    try {
      // Try to get chain stats from the node database API
      const data = await fetchJson<{
        current?: {
          chaindataSize?: number | null;
          ancientSize?: number | null;
          stateSize?: number | null;
          collectedAt?: string | null;
        } | null;
      }>(`/api/v1/nodes/${nodeId}/database`);
      // Map DB data into chain stats shape
      setStats({
        chaindataSize: data.current?.chaindataSize ?? null,
        ancientSize: data.current?.ancientSize ?? null,
        stateSize: data.current?.stateSize ?? null,
        collectedAt: data.current?.collectedAt ?? null,
      });
      setError(null);
    } catch (err) {
      // Surface the failure instead of silently degrading (#160).
      setError(errorStateFromException(err));
    } finally {
      setLoading(false);
    }
  }, [nodeId]);

  useEffect(() => {
    setLoading(true);
    fetchStats();
    const interval = setInterval(fetchStats, 60_000);
    return () => clearInterval(interval);
  }, [fetchStats]);

  // Derive from status prop as fallback
  const chaindata = stats?.chaindataSize ?? status?.database?.chaindata ?? status?.storage?.chainDataSize ?? null;
  const ancient = stats?.ancientSize ?? status?.database?.ancient ?? null;
  const stateSize = stats?.stateSize ?? null;

  // Derive live chaindata (non-frozen) = chaindata - ancient
  const liveChaindata = chaindata != null && ancient != null ? Math.max(0, chaindata - ancient) : null;

  if (loading) {
    return (
      <div className="card-xdc animate-pulse">
        <div className="h-6 w-48 bg-[var(--bg-input)] rounded-xl mb-4" />
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="h-24 bg-[var(--bg-hover)] rounded-xl" />
          ))}
        </div>
      </div>
    );
  }

  const noData = chaindata == null && ancient == null && stateSize == null;

  // Fetch failed and the status prop has no fallback data — recovery card (#160).
  if (noData && error) {
    return (
      <div className="card-xdc">
        <div className="flex items-center gap-3 mb-2">
          <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
            <Layers className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          </div>
          <h2 className="text-base font-medium text-[var(--text-primary)]">Chain Data Breakdown</h2>
        </div>
        <ErrorState
          title="Could not load chain data"
          message={error.message}
          onRetry={error.retryable === false ? undefined : () => { setLoading(true); void fetchStats(); }}
        />
      </div>
    );
  }

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-3 mb-5">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
          <Layers className={`${ICON_CARD} text-[var(--accent-blue)]`} />
        </div>
        <div>
          <h2 className="text-base font-medium text-[var(--text-primary)] flex items-center gap-2">Chain Data Breakdown <span className="ml-2 px-2 py-0.5 text-xs font-medium bg-gradient-to-r from-blue-500 to-purple-500 text-[var(--text-primary)] rounded-full uppercase tracking-wide">New</span></h2>
          <p className="text-sm text-[var(--text-muted)]">
            Headers / bodies / receipts / state / freezer
          </p>
        </div>
        {stats?.collectedAt && (
          <span className="ml-auto text-xs text-[var(--text-muted)]">
            {new Date(stats.collectedAt).toLocaleTimeString()}
          </span>
        )}
      </div>

      {noData ? (
        <div className="py-8 text-center text-[var(--text-muted)] text-sm">
          <Database className={`${ICON_EMPTY} mx-auto mb-2 opacity-40`} />
          <p>No chain data stats available.</p>
          <p className="text-xs mt-1">SkyOne agent will collect on next cycle.</p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-4">
            <StatCard
              icon={Layers}
              label="Live Chaindata"
              value={formatBytes(liveChaindata)}
              sub="headers + bodies + receipts"
              color="var(--accent-blue)"
            />
            <StatCard
              icon={Archive}
              label="Freezer (Ancient)"
              value={formatBytes(ancient)}
              sub="immutable chain history"
              color="var(--success)"
            />
            <StatCard
              icon={Database}
              label="State (Trie)"
              value={formatBytes(stateSize)}
              sub="current world state"
              color="var(--purple)"
            />
            <StatCard
              icon={HardDrive}
              label="Total Chaindata"
              value={formatBytes(chaindata)}
              sub="live + freezer"
              color="var(--warning)"
            />
            <StatCard
              icon={FileText}
              label="Freezer Ratio"
              value={
                chaindata != null && ancient != null && chaindata > 0
                  ? `${((ancient / chaindata) * 100).toFixed(1)}%`
                  : '—'
              }
              sub="archived / total"
              color="var(--text-muted)"
            />
          </div>

          {/* Visual breakdown bar */}
          {chaindata != null && chaindata > 0 && (
            <div className="p-4 rounded-xl bg-[var(--bg-hover)] border border-[var(--border-subtle)]">
              <div className="text-xs text-[var(--text-muted)] mb-2 uppercase tracking-wider">Size breakdown</div>
              <div className="flex h-3 rounded-full overflow-hidden gap-0.5">
                {liveChaindata != null && liveChaindata > 0 && (
                  <div
                    className="h-full"
                    style={{ width: `${(liveChaindata / chaindata) * 100}%`, backgroundColor: 'var(--accent-blue)', minWidth: 4 }}
                    title={`Live: ${formatBytes(liveChaindata)}`}
                  />
                )}
                {ancient != null && ancient > 0 && (
                  <div
                    className="h-full"
                    style={{ width: `${(ancient / chaindata) * 100}%`, backgroundColor: 'var(--success)', minWidth: 4 }}
                    title={`Freezer: ${formatBytes(ancient)}`}
                  />
                )}
                {stateSize != null && stateSize > 0 && chaindata > 0 && (
                  <div
                    className="h-full"
                    style={{ width: `${Math.min(100, (stateSize / (chaindata + stateSize)) * 100)}%`, backgroundColor: 'var(--purple)', minWidth: 4 }}
                    title={`State: ${formatBytes(stateSize)}`}
                  />
                )}
              </div>
              <div className="flex flex-wrap gap-3 mt-2">
                {[
                  { label: 'Live', color: 'var(--accent-blue)', value: formatBytes(liveChaindata) },
                  { label: 'Freezer', color: 'var(--success)', value: formatBytes(ancient) },
                  { label: 'State', color: 'var(--purple)', value: formatBytes(stateSize) },
                ].filter(s => s.value !== '—').map(s => (
                  <div key={s.label} className="flex items-center gap-1.5 text-xs">
                    <div className="w-2.5 h-2.5 rounded-xl" style={{ backgroundColor: s.color }} />
                    <span className="text-[var(--text-secondary)]">{s.label}</span>
                    <span className="font-medium text-[var(--text-primary)]">{s.value}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

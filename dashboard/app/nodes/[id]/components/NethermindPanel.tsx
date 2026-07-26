'use client';

/**
 * NethermindPanel — Issue #55
 * Shows XdcStateRootCache hit/miss rate and cache size for Nethermind nodes.
 */

import { NodeStatus } from './types';

interface NethermindMetrics {
  xdcStateRootCache?: {
    hits: number;
    misses: number;
    size: number;
    maxSize: number;
  };
  prunedBlocks?: number;
  dbSize?: string;
  chainLevelCacheSize?: number;
}

interface Props {
  status: NodeStatus | null;
  /** Extra Nethermind-specific metrics from the agent */
  metrics?: NethermindMetrics;
}

function Gauge({ label, value, max }: { label: string; value: number; max: number }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  const color =
    pct < 50 ? '#4ade80' : pct < 80 ? '#facc15' : '#f87171';
  return (
    <div>
      <div className="flex justify-between text-xs text-[var(--text-secondary)] mb-1">
        <span>{label}</span>
        <span className="font-mono">
          {value.toLocaleString()} / {max.toLocaleString()}
        </span>
      </div>
      <div className="w-full bg-[var(--bg-card-hover)] rounded-full h-2">
        <div
          className="h-2 rounded-full transition-all duration-500"
          style={{ width: `${pct}%`, background: color }}
        />
      </div>
    </div>
  );
}

function StatRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between text-sm py-1.5 border-b border-[var(--border-card)] last:border-0">
      <span className="text-[var(--text-secondary)]">{label}</span>
      <span className="text-[var(--text-primary)] font-mono">{value}</span>
    </div>
  );
}

export default function NethermindPanel({ status, metrics }: Props) {
  if (!status) return null;

  const cache = metrics?.xdcStateRootCache;
  const total = cache ? cache.hits + cache.misses : 0;
  const hitRate = total > 0 ? ((cache!.hits / total) * 100).toFixed(1) : null;
  const missRate = total > 0 ? ((cache!.misses / total) * 100).toFixed(1) : null;

  // Only render for Nethermind clients
  const clientType = String(status.clientType ?? '').toLowerCase();
  if (clientType && clientType !== 'nethermind' && clientType !== 'nm') {
    return null;
  }

  return (
    <div className="bg-[var(--bg-card)] rounded-xl p-5">
      <div className="flex items-center gap-2 mb-4">
        <div className="w-2 h-6 rounded-full" style={{ background: '#fb923c' }} />
        <h2 className="text-base font-medium text-[var(--text-primary)] flex items-center gap-2">Nethermind Internals <span className="ml-2 px-2 py-0.5 text-xs font-medium bg-gradient-to-r from-blue-500 to-purple-500 text-[var(--text-primary)] rounded-full uppercase tracking-wide">New</span></h2>
      </div>

      {/* XdcStateRootCache */}
      <div className="mb-4">
        <p className="text-xs text-[var(--text-secondary)] uppercase tracking-wide mb-3">
          XdcStateRootCache
        </p>

        {cache ? (
          <div className="space-y-3">
            <Gauge label="Cache Usage" value={cache.size} max={cache.maxSize || 1} />

            <div className="grid grid-cols-2 gap-3">
              <div className="bg-[var(--bg-card-hover)] rounded-xl p-3 text-center">
                <p className="text-xs text-[var(--text-secondary)] mb-1">Hit Rate</p>
                <p className="text-2xl font-medium text-green-400">
                  {hitRate != null ? `${hitRate}%` : '—'}
                </p>
                <p className="text-xs text-[var(--text-tertiary)] mt-0.5">
                  {cache.hits.toLocaleString()} hits
                </p>
              </div>
              <div className="bg-[var(--bg-card-hover)] rounded-xl p-3 text-center">
                <p className="text-xs text-[var(--text-secondary)] mb-1">Miss Rate</p>
                <p className="text-2xl font-medium text-orange-400">
                  {missRate != null ? `${missRate}%` : '—'}
                </p>
                <p className="text-xs text-[var(--text-tertiary)] mt-0.5">
                  {cache.misses.toLocaleString()} misses
                </p>
              </div>
            </div>

            <div className="bg-[var(--bg-card-hover)] rounded-xl p-3">
              <StatRow label="Cache Size" value={cache.size.toLocaleString()} />
              <StatRow label="Max Cache Size" value={cache.maxSize.toLocaleString()} />
              <StatRow
                label="Total Lookups"
                value={total.toLocaleString()}
              />
            </div>
          </div>
        ) : (
          <div className="bg-[var(--bg-card-hover)] rounded-xl p-4 text-center">
            <p className="text-[var(--text-secondary)] text-sm">Cache metrics not available.</p>
            <p className="text-[var(--text-tertiary)] text-xs mt-1">
              Ensure SkyOne agent is running with Nethermind metrics enabled.
            </p>
          </div>
        )}
      </div>

      {/* Other Nethermind metrics */}
      {(metrics?.prunedBlocks != null ||
        metrics?.dbSize != null ||
        metrics?.chainLevelCacheSize != null) && (
        <div>
          <p className="text-xs text-[var(--text-secondary)] uppercase tracking-wide mb-2">
            Additional Stats
          </p>
          <div className="bg-[var(--bg-card-hover)] rounded-xl p-3">
            {metrics.prunedBlocks != null && (
              <StatRow
                label="Pruned Blocks"
                value={metrics.prunedBlocks.toLocaleString()}
              />
            )}
            {metrics.dbSize != null && (
              <StatRow label="DB Size" value={metrics.dbSize} />
            )}
            {metrics.chainLevelCacheSize != null && (
              <StatRow
                label="Chain Level Cache"
                value={metrics.chainLevelCacheSize.toLocaleString()}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

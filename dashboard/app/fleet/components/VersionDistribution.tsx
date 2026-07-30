'use client';

/**
 * VersionDistribution — Issue #53
 * Pie/bar chart showing client type + version distribution across fleet.
 */

import { useEffect, useState, type ReactElement } from 'react';
import { DataState } from '@/components/ui';
import { deriveListDataState } from '@/lib/data-state';

interface VersionBucket {
  clientType: string;
  clientVersion: string;
  count: number;
}

interface Props {
  /** Pre-fetched data (optional). If not provided, fetched from API. */
  data?: VersionBucket[];
}

const CLIENT_COLORS: Record<string, string> = {
  gp5: '#22d3ee',
  erigon: '#a78bfa',
  nethermind: '#fb923c',
  reth: '#4ade80',
  unknown: 'var(--text-secondary)',
};

function clientColor(type: string): string {
  return CLIENT_COLORS[type.toLowerCase()] ?? CLIENT_COLORS.unknown ?? 'var(--text-secondary)';
}

export default function VersionDistribution({ data: propData }: Props) {
  const [data, setData] = useState<VersionBucket[]>(propData ?? []);
  const [loading, setLoading] = useState(!propData);
  // #889 — this fetch used to `.catch(() => {})`: a failed request left
  // `data` at its empty-array default and rendered the exact same "No data
  // available." copy as a genuinely empty fleet, indistinguishable from
  // each other. Track the failure explicitly so it renders as an error
  // with retry instead.
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<'bar' | 'pie'>('bar');

  const load = () => {
    if (propData) return;
    setLoading(true);
    setError(null);
    fetch('/api/fleet')
      .then((r) => {
        if (!r.ok) throw new Error(`Failed to load fleet data (HTTP ${r.status}).`);
        return r.json();
      })
      .then((json) => {
        // Aggregate client_type + client_version from fleet nodes
        const buckets = new Map<string, number>();
        const nodes: any[] = json.nodes ?? json ?? [];
        for (const node of nodes) {
          const key = `${node.client_type ?? 'unknown'}__${node.client_version ?? 'unknown'}`;
          buckets.set(key, (buckets.get(key) ?? 0) + 1);
        }
        setData(
          [...buckets.entries()].map(([k, count]) => {
            const [clientType, clientVersion] = k.split('__');
            return { clientType: clientType ?? 'unknown', clientVersion: clientVersion ?? 'unknown', count };
          })
        );
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Failed to load fleet version data.');
      })
      .finally(() => setLoading(false));
  };

  useEffect(load, [propData]);

  const total = data.reduce((s, b) => s + b.count, 0);

  // Aggregate by clientType for simplified view
  const byType = new Map<string, number>();
  for (const b of data) {
    byType.set(b.clientType, (byType.get(b.clientType) ?? 0) + b.count);
  }

  return (
    <div className="bg-[var(--bg-card)] rounded-xl p-5">
      <h2 className="text-base font-medium text-[var(--text-primary)] mb-3">Client Version Distribution</h2>
      <DataState
        state={deriveListDataState({ loading, error, items: data })}
        onRetry={load}
        empty={{ title: 'No version data available.' }}
      >
        {/* Header */}
        <div className="flex items-center justify-between mb-4">
          <div className="flex gap-2">
            <button
              onClick={() => setView('bar')}
              className={`px-3 py-1 rounded-xl text-xs ${view === 'bar' ? 'bg-cyan-600 text-[var(--text-primary)]' : 'bg-[var(--bg-card-hover)] text-[var(--text-secondary)]'}`}
            >
              Bar
            </button>
            <button
              onClick={() => setView('pie')}
              className={`px-3 py-1 rounded-xl text-xs ${view === 'pie' ? 'bg-cyan-600 text-[var(--text-primary)]' : 'bg-[var(--bg-card-hover)] text-[var(--text-secondary)]'}`}
            >
              Pie
            </button>
          </div>
        </div>

        {view === 'bar' ? (
          <BarView data={data} total={total} />
        ) : (
          <PieView byType={byType} total={total} />
        )}

        {/* Version breakdown table */}
        <div className="mt-4">
          <p className="text-xs text-[var(--text-secondary)] mb-2 uppercase tracking-wide">Version Breakdown</p>
          <div className="space-y-1 max-h-40 overflow-y-auto">
            {data
              .sort((a, b) => b.count - a.count)
              .map((b) => (
                <div
                  key={`${b.clientType}-${b.clientVersion}`}
                  className="flex items-center justify-between text-xs"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className="w-2 h-2 rounded-full flex-shrink-0"
                      style={{ background: clientColor(b.clientType) }}
                    />
                    <span className="text-[var(--text-secondary)] font-mono">
                      {b.clientType}@{b.clientVersion}
                    </span>
                  </div>
                  <span className="text-[var(--text-primary)] font-mono">
                    {b.count} ({((b.count / total) * 100).toFixed(0)}%)
                  </span>
                </div>
              ))}
          </div>
        </div>
      </DataState>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Bar chart
// ─────────────────────────────────────────────────────────────────────────────

function BarView({ data, total }: { data: VersionBucket[]; total: number }) {
  const sorted = [...data].sort((a, b) => b.count - a.count);
  return (
    <div className="space-y-2">
      {sorted.map((b) => {
        const pct = (b.count / total) * 100;
        return (
          <div key={`${b.clientType}-${b.clientVersion}`}>
            <div className="flex justify-between text-xs text-[var(--text-secondary)] mb-0.5">
              <span>
                <span style={{ color: clientColor(b.clientType) }}>{b.clientType}</span>{' '}
                <span className="text-[var(--text-tertiary)]">v{b.clientVersion}</span>
              </span>
              <span className="font-mono">
                {b.count} node{b.count !== 1 ? 's' : ''}
              </span>
            </div>
            <div className="w-full bg-[var(--bg-card-hover)] rounded-full h-3">
              <div
                className="h-3 rounded-full transition-all duration-500"
                style={{ width: `${pct}%`, background: clientColor(b.clientType) }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Pie chart (SVG)
// ─────────────────────────────────────────────────────────────────────────────

function PieView({ byType, total }: { byType: Map<string, number>; total: number }) {
  const SIZE = 160;
  const R = 60;
  const CX = SIZE / 2;
  const CY = SIZE / 2;

  const slices: ReactElement[] = [];
  let cumAngle = -Math.PI / 2; // start from top

  const entries = [...byType.entries()].sort((a, b) => b[1] - a[1]);

  for (const [type, count] of entries) {
    const angle = (count / total) * 2 * Math.PI;
    const x1 = CX + R * Math.cos(cumAngle);
    const y1 = CY + R * Math.sin(cumAngle);
    const x2 = CX + R * Math.cos(cumAngle + angle);
    const y2 = CY + R * Math.sin(cumAngle + angle);
    const largeArc = angle > Math.PI ? 1 : 0;
    const d = `M${CX},${CY} L${x1},${y1} A${R},${R} 0 ${largeArc},1 ${x2},${y2} Z`;
    slices.push(<path key={type} d={d} fill={clientColor(type)} opacity={0.85} />);
    cumAngle += angle;
  }

  return (
    <div className="flex items-center gap-6">
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="w-32 h-32 flex-shrink-0">
        {slices}
      </svg>
      <div className="space-y-1">
        {entries.map(([type, count]) => (
          <div key={type} className="flex items-center gap-2 text-xs">
            <span
              className="w-3 h-3 rounded-xl flex-shrink-0"
              style={{ background: clientColor(type) }}
            />
            <span className="text-[var(--text-secondary)] capitalize">{type}</span>
            <span className="text-[var(--text-primary)] font-mono ml-1">
              {count} ({((count / total) * 100).toFixed(0)}%)
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

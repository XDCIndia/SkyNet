'use client';

/**
 * NodeComparison — Issue #54
 * Select 2–3 nodes and view side-by-side metrics comparison.
 */

import { useEffect, useState } from 'react';
import { DataState } from '@/components/ui';
import { deriveListDataState } from '@/lib/data-state';

interface NodeSummary {
  id: string;
  name: string;
  client_type?: string;
  client_version?: string;
  block_height?: number;
  peer_count?: number;
  sync_percent?: number;
  is_syncing?: boolean;
  cpu_percent?: number;
  memory_percent?: number;
  disk_percent?: number;
  uptime?: number;
  is_active?: boolean;
}

interface Props {
  nodes?: NodeSummary[];
}

const MAX_SELECT = 3;

function StatCell({
  label,
  values,
  format = (v: any) => String(v ?? '—'),
  highlight = false,
}: {
  label: string;
  values: (string | number | boolean | null | undefined)[];
  format?: (v: any) => string;
  highlight?: boolean;
}) {
  // Find best value index for highlighting
  const numericVals = values.map((v) => (v != null ? Number(v) : null));
  const maxVal = Math.max(...numericVals.filter((v) => v != null) as number[]);

  return (
    <tr className="border-b border-[var(--border-card)]">
      <td className="text-[var(--text-secondary)] text-xs py-2 pr-4 whitespace-nowrap">{label}</td>
      {values.map((v, i) => {
        const isMax = highlight && numericVals[i] === maxVal && maxVal > 0;
        return (
          <td
            key={i}
            className={`text-xs py-2 px-2 font-mono text-center ${
              isMax ? 'text-green-400 font-medium' : 'text-[var(--text-primary)]'
            }`}
          >
            {format(v)}
          </td>
        );
      })}
    </tr>
  );
}

export default function NodeComparison({ nodes: propNodes }: Props) {
  const [allNodes, setAllNodes] = useState<NodeSummary[]>(propNodes ?? []);
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(!propNodes);
  // #889 — this fetch used to `.catch(() => {})`: a failed request left
  // `allNodes` empty, which then rendered the same "select at least 2 nodes"
  // prompt as a fleet that genuinely has zero nodes registered — the user
  // has no way to tell "there's nothing to select" from "the request to
  // fetch the selectable nodes failed".
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    if (propNodes) return;
    setLoading(true);
    setError(null);
    fetch('/api/fleet')
      .then((r) => {
        if (!r.ok) throw new Error(`Failed to load fleet nodes (HTTP ${r.status}).`);
        return r.json();
      })
      .then((json) => setAllNodes(json.nodes ?? json ?? []))
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Failed to load fleet nodes.');
      })
      .finally(() => setLoading(false));
  };

  useEffect(load, [propNodes]);

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      if (prev.includes(id)) return prev.filter((s) => s !== id);
      if (prev.length >= MAX_SELECT) return prev; // cap at MAX_SELECT
      return [...prev, id];
    });
  };

  const comparedNodes = allNodes.filter((n) => selected.includes(n.id));

  return (
    <div className="bg-[var(--bg-card)] rounded-xl p-5">
      <h2 className="text-base font-medium text-[var(--text-primary)] mb-4">Node Comparison</h2>
      <DataState
        state={deriveListDataState({ loading, error, items: allNodes })}
        onRetry={load}
        empty={{ title: 'No fleet nodes available to compare.' }}
      >
      <p className="text-xs text-[var(--text-secondary)] mb-3">
        Select up to {MAX_SELECT} nodes to compare side-by-side.
      </p>

      {/* Node selector chips */}
      <div className="flex flex-wrap gap-2 mb-5">
        {allNodes.map((n) => {
          const isSelected = selected.includes(n.id);
          const disabled = !isSelected && selected.length >= MAX_SELECT;
          return (
            <button
              key={n.id}
              onClick={() => !disabled && toggleSelect(n.id)}
              className={`px-3 py-1 rounded-full text-xs border transition-colors ${
                isSelected
                  ? 'bg-cyan-600 border-cyan-500 text-[var(--text-primary)]'
                  : disabled
                  ? 'bg-[var(--bg-card-hover)] border-[var(--border-card)] text-[var(--text-tertiary)] cursor-not-allowed'
                  : 'bg-[var(--bg-card-hover)] border-[var(--border-card)] text-[var(--text-secondary)] hover:border-cyan-600'
              }`}
            >
              {n.name}
            </button>
          );
        })}
      </div>

      {/* Comparison table */}
      {comparedNodes.length >= 2 ? (
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-[var(--border-card)]">
                <th className="text-left text-xs text-[var(--text-secondary)] py-2 pr-4">Metric</th>
                {comparedNodes.map((n) => (
                  <th
                    key={n.id}
                    className="text-center text-xs text-cyan-300 py-2 px-2 font-medium"
                  >
                    {n.name}
                    <br />
                    <span className="text-[var(--text-tertiary)] font-normal text-xs">
                      {n.client_type ?? 'unknown'}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <StatCell
                label="Client Version"
                values={comparedNodes.map((n) => n.client_version)}
                format={(v) => v ?? '—'}
              />
              <StatCell
                label="Block Height"
                values={comparedNodes.map((n) => n.block_height)}
                format={(v) => (v != null ? Number(v).toLocaleString() : '—')}
                highlight
              />
              <StatCell
                label="Sync %"
                values={comparedNodes.map((n) => n.sync_percent)}
                format={(v) => (v != null ? `${Number(v).toFixed(1)}%` : '—')}
                highlight
              />
              <StatCell
                label="Syncing"
                values={comparedNodes.map((n) => n.is_syncing)}
                format={(v) => (v ? '🔄 Yes' : '✅ No')}
              />
              <StatCell
                label="Peers"
                values={comparedNodes.map((n) => n.peer_count)}
                format={(v) => (v != null ? String(v) : '—')}
                highlight
              />
              <StatCell
                label="CPU %"
                values={comparedNodes.map((n) => n.cpu_percent)}
                format={(v) => (v != null ? `${Number(v).toFixed(1)}%` : '—')}
              />
              <StatCell
                label="Memory %"
                values={comparedNodes.map((n) => n.memory_percent)}
                format={(v) => (v != null ? `${Number(v).toFixed(1)}%` : '—')}
              />
              <StatCell
                label="Disk %"
                values={comparedNodes.map((n) => n.disk_percent)}
                format={(v) => (v != null ? `${Number(v).toFixed(1)}%` : '—')}
              />
              <StatCell
                label="Status"
                values={comparedNodes.map((n) => n.is_active)}
                format={(v) => (v ? '🟢 Online' : '🔴 Offline')}
              />
            </tbody>
          </table>
        </div>
      ) : (
        <div className="bg-[var(--bg-card-hover)] rounded-xl p-4 text-center">
          <p className="text-[var(--text-secondary)] text-sm">
            {selected.length === 0
              ? 'Select at least 2 nodes above to compare.'
              : 'Select one more node to start comparison.'}
          </p>
        </div>
      )}
      </DataState>
    </div>
  );
}

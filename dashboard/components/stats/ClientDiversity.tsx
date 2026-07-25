'use client';

import { useMemo } from 'react';
import { Boxes } from 'lucide-react';
import {
  aggregateClientDiversity,
  type ClientDiversityEntry,
  type ClientDiversityGroup,
} from '@/lib/clients';

export interface ClientDiversityProps {
  /** Nodes to count — pass only the ones that should represent the live fleet. */
  entries: ClientDiversityEntry[];
  /** Optional subtitle context, e.g. the selected network label. */
  context?: string | null;
}

/**
 * Stable per-client colors (CSS vars from globals.css). Known clients get a
 * fixed color so the bar doesn't reshuffle between polls; anything new falls
 * back to the rotation by rank.
 */
const KEY_COLORS: Record<string, string> = {
  xdc: 'var(--accent-blue)',
  geth: 'var(--purple)',
  besu: 'var(--warning)',
  erigon: 'var(--orange)',
  reth: 'var(--success)',
  nethermind: 'var(--pink)',
  xone: 'var(--cyan)',
};
const FALLBACK_COLORS = ['var(--critical)', 'var(--accent-blue-light)'];

function groupColor(group: ClientDiversityGroup, rank: number): string {
  return KEY_COLORS[group.key] ?? FALLBACK_COLORS[rank % FALLBACK_COLORS.length] ?? 'var(--critical)';
}

function versionSummary(group: ClientDiversityGroup): string {
  const shown = group.versions.slice(0, 3).map(v => `${v.version} ×${v.count}`);
  const rest = group.versions.length - shown.length;
  return rest > 0 ? `${shown.join(' · ')} · +${rest} more` : shown.join(' · ');
}

/**
 * ethernodes.org-style client diversity panel: a stacked share bar across the
 * fleet plus a legend with per-client counts, percentages and the version
 * breakdown underneath.
 */
export default function ClientDiversity({ entries, context }: ClientDiversityProps) {
  const groups = useMemo(() => aggregateClientDiversity(entries), [entries]);
  const total = entries.length;

  if (total === 0) return null;

  return (
    <section
      aria-label="Client diversity"
      className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-2xl p-4"
    >
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Boxes className="w-4 h-4 text-[var(--accent-blue)]" aria-hidden="true" />
          <h2 className="text-[14px] font-medium text-[var(--text-primary)]">Client Diversity</h2>
        </div>
        <span className="text-[12px] text-[var(--text-secondary)]">
          {total} node{total === 1 ? '' : 's'}
          {context ? ` · ${context}` : ''}
        </span>
      </div>

      {/* Stacked share bar */}
      <div
        role="img"
        aria-label={groups.map(g => `${g.name} ${g.pct}%`).join(', ')}
        className="flex h-3 w-full rounded-full overflow-hidden bg-[var(--bg-input)]"
      >
        {groups.map((g, i) => (
          <div
            key={g.key}
            title={`${g.name}: ${g.count} (${g.pct}%)`}
            style={{ width: `${g.pct}%`, backgroundColor: groupColor(g, i) }}
          />
        ))}
      </div>

      {/* Legend */}
      <ul className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-2.5">
        {groups.map((g, i) => (
          <li key={g.key} className="min-w-0">
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="inline-block w-2.5 h-2.5 rounded-sm shrink-0"
                style={{ backgroundColor: groupColor(g, i) }}
              />
              <span className="text-[13px] font-medium text-[var(--text-primary)] truncate">
                {g.name}
              </span>
              <span className="ml-auto text-[12px] tabular-nums text-[var(--text-secondary)] whitespace-nowrap">
                {g.count} · {g.pct}%
              </span>
            </div>
            <p className="mt-0.5 pl-[18px] text-[11px] font-mono text-[var(--text-tertiary)] truncate">
              {versionSummary(g)}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

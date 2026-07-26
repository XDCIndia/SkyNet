'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import { AlertTriangle, Boxes } from 'lucide-react';
import {
  aggregateClientDiversity,
  findSuperminorityRisk,
  SUPERMINORITY_THRESHOLD_PCT,
  type ClientDiversityEntry,
  type ClientDiversityGroup,
} from '@/lib/clients';

export interface ClientDiversityProps {
  /** Nodes to count — pass only the ones that should represent the live fleet. */
  entries?: ClientDiversityEntry[];
  /** Precomputed groups (e.g. from /api/v1/clients/diversity) — wins over entries. */
  groups?: ClientDiversityGroup[];
  /** Optional subtitle context, e.g. the selected network label. */
  context?: string | null;
  /** Link the panel header to the standalone /clients/diversity trend page (#476). */
  trendLink?: boolean;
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
export default function ClientDiversity({ entries, groups: groupsProp, context, trendLink = false }: ClientDiversityProps) {
  const groups = useMemo(
    () => groupsProp ?? aggregateClientDiversity(entries ?? []),
    [groupsProp, entries]
  );
  const total = useMemo(() => groups.reduce((sum, g) => sum + g.count, 0), [groups]);
  const superminority = useMemo(() => findSuperminorityRisk(groups), [groups]);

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
        <span className="flex items-center gap-3 text-[12px] text-[var(--text-secondary)]">
          <span>
            {total} node{total === 1 ? '' : 's'}
            {context ? ` · ${context}` : ''}
          </span>
          {trendLink && (
            <Link
              href="/clients/diversity"
              className="text-[var(--accent-blue)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-blue)]"
            >
              History →
            </Link>
          )}
        </span>
      </div>

      {/* #476: superminority warning — one client above ⅔ of the fleet can
          halt the chain or finalize an invalid block on its own. */}
      {superminority && (
        <div
          role="alert"
          className="mb-3 flex items-start gap-2 rounded-xl border border-[var(--warning)] bg-[var(--bg-input)] px-3 py-2.5"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-[var(--warning)]" aria-hidden="true" />
          <p className="text-[12px] leading-snug text-[var(--text-primary)]">
            <span className="font-medium">Superminority risk:</span> {superminority.name} runs{' '}
            {superminority.pct}% of {total} node{total === 1 ? '' : 's'} (&gt;
            {SUPERMINORITY_THRESHOLD_PCT}%). A bug in this client alone could halt the network —
            run a minority client to improve resilience.
          </p>
        </div>
      )}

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

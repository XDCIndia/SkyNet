'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import { AlertTriangle, Boxes } from 'lucide-react';
import {
  aggregateClientDiversity,
  clientAccentColor,
  findSuperminorityRisk,
  SUPERMINORITY_THRESHOLD_PCT,
  type ClientDiversityEntry,
  type ClientDiversityGroup,
} from '@/lib/clients';
import ClientLogo from '@/components/clients/ClientLogo';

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

// Per-client accent colors + lettermarks (issue #870) live in lib/clients.ts
// as clientAccentColor()/clientMarkGlyph() — shared with ClientLogo so the
// legend dot, the stacked bar segment and the lettermark avatar are always
// the same color for a given client.
function groupColor(group: ClientDiversityGroup, rank: number): string {
  return clientAccentColor(group.key, rank);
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
      className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-xl p-4"
    >
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Boxes className="w-4 h-4 text-[var(--accent-blue)]" aria-hidden="true" />
          <h2 className="text-base font-medium text-[var(--text-primary)]">Client Diversity</h2>
        </div>
        <span className="flex items-center gap-3 text-xs text-[var(--text-secondary)]">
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
          <p className="text-xs leading-snug text-[var(--text-primary)]">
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
              {/* #870: per-client lettermark, same accent color as the bar
                  segment above. Additive only — the text label right next
                  to it is what actually names the client (colour alone,
                  and colour-blind readers, aren't relied on). */}
              <ClientLogo clientKey={g.key} name={g.name} rank={i} />
              <span className="text-sm font-medium text-[var(--text-primary)] truncate">
                {g.name}
              </span>
              <span className="ml-auto text-xs font-mono-nums text-[var(--text-secondary)] whitespace-nowrap">
                {g.count} · {g.pct}%
              </span>
            </div>
            <p className="mt-0.5 pl-7 text-xs font-mono text-[var(--text-tertiary)] truncate">
              {versionSummary(g)}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

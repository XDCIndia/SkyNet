'use client';

import { useMemo } from 'react';
import { Boxes, Clock, CircleOff, HelpCircle } from 'lucide-react';
import {
  buildChainClientStrip,
  type ChainClientStripEntry,
  type ClientChainMatrixEntry,
} from '@/lib/client-chain-matrix';
import type { ClientDiversityEntry } from '@/lib/clients';
import ClientLogo from '@/components/clients/ClientLogo';

export interface ChainClientStripProps {
  chainId: number;
  chainLabel: string;
  /** This chain's own active nodes (e.g. the page's `filteredNodes`, already
   *  RT-SERVER-2-narrowed to this chain — that narrowing is exactly right
   *  for "present here" counts). */
  entries: ClientDiversityEntry[];
  /** Best-effort fleet-wide entries — may itself be narrowed to this chain
   *  (the normal drill-in state); `buildChainClientStrip` detects that and
   *  degrades honestly rather than guessing. See lib/client-chain-matrix.ts. */
  fleetEntries: ClientChainMatrixEntry[];
}

function Chip({ entry }: { entry: ChainClientStripEntry }) {
  if (entry.presence.measured) {
    return (
      <li className="inline-flex items-center gap-1.5 text-xs">
        <ClientLogo clientKey={entry.key} name={entry.name} />
        <span className="font-medium text-[var(--text-primary)]">{entry.name}</span>
        <span className="font-mono-nums text-[var(--text-secondary)]">{entry.presence.value.count}</span>
        {!entry.expected && (
          <span className="text-[var(--text-tertiary)]" aria-label="observed, not part of the fleet's expected-client set">
            *
          </span>
        )}
      </li>
    );
  }

  // Absent-but-expected. Three possible causes, never collapsed into one
  // generic "missing": running elsewhere in the fleet, nowhere in the fleet,
  // or (the #972 subtlety) can't be told apart from this chain-scoped view.
  const Icon =
    entry.coverageState === 'absent-elsewhere' ? Clock : entry.coverageState === 'absent-fleet' ? CircleOff : HelpCircle;
  const iconColor =
    entry.coverageState === 'absent-elsewhere' ? 'text-[var(--warning)]' : 'text-[var(--text-tertiary)]';
  const srLabel =
    entry.coverageState === 'absent-elsewhere'
      ? 'not yet syncing here'
      : entry.coverageState === 'absent-fleet'
        ? 'not deployed'
        : 'unmeasured — cannot tell elsewhere from nowhere';

  return (
    <li className="inline-flex items-center gap-1.5 text-xs">
      <ClientLogo clientKey={entry.key} name={entry.name} className="opacity-50" />
      <span className="text-[var(--text-secondary)]">{entry.name}</span>
      <details className="inline-block">
        <summary className={`cursor-pointer list-none underline decoration-dotted ${iconColor}`}>
          <span aria-hidden="true" className="inline-flex items-center">
            <Icon className="w-3 h-3" />
          </span>
          <span className="sr-only">{srLabel}</span>
        </summary>
        <p className="mt-1 text-xs text-[var(--text-secondary)] max-w-[16rem] whitespace-normal">
          {entry.presence.reason}
        </p>
      </details>
    </li>
  );
}

/**
 * Per-chain client strip (#972 — fixes the drill-in regression #952/#925
 * step 5 introduced by gating the fleet-wide `ClientChainMatrix` to
 * `selected === 'all'` and removing the old per-chain `ClientDiversity`
 * panel entirely, with nothing added back for a single-chain view).
 *
 * Deliberately NOT the old `ClientDiversity` panel restored as-is: that
 * component renders a stacked share bar, a full legend grid (version
 * breakdowns included) and a "not yet represented" badge row — real height
 * on a page that went from 130,668px to 1,705px on a drill-in specifically
 * to stop repeating structure. This is one compact card: a header line plus
 * one wrapped row of name+count/absence chips, reusing `ClientLogo` (#913
 * phase 4 marks, `aria-hidden`, real adjacent text label) for identity and
 * `computeClientCoverage()` — via `buildChainClientStrip`, never a second
 * coverage rule — for presence/absence.
 */
export default function ChainClientStrip({ chainId, entries, fleetEntries }: ChainClientStripProps) {
  const strip = useMemo(
    () => buildChainClientStrip(chainId, entries, fleetEntries),
    [chainId, entries, fleetEntries]
  );

  if (strip.entries.length === 0) return null;

  return (
    <section aria-label="Client diversity on this chain" className="card-xdc">
      <div className="flex items-center gap-2 mb-2 flex-wrap">
        <Boxes className="w-4 h-4 text-[var(--accent-blue)]" aria-hidden="true" />
        <h2 className="text-sm font-medium text-[var(--text-primary)]">Clients</h2>
      </div>

      <ul className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        {strip.entries.map((e) => (
          <Chip key={e.key} entry={e} />
        ))}
      </ul>
    </section>
  );
}

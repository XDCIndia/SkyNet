'use client';

import { useEffect, useState } from 'react';
import type { StatsRecentBlock } from '@/lib/hooks/useWebSocket';
import { formatCompactNumber } from '@/lib/formatters';

export interface RecentBlocksProps {
  /** Newest-first window for the selected chain (null = no data yet). */
  blocks: StatsRecentBlock[] | null;
  chainLabel: string | null;
  /** #523/#537: the chain stopped reporting — show staleness, not "loading". */
  stale?: boolean;
}

function truncateMiddle(value: string, start: number, end: number): string {
  if (value.length <= start + end + 1) return value;
  return `${value.slice(0, start)}…${value.slice(-end)}`;
}

/** Ticking age label: seconds under a minute, then m s, then h m. */
export function formatAge(ageSec: number): string {
  const s = Math.max(0, Math.floor(ageSec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/**
 * Recent-blocks live ticker for /stats (RT-UI-1): the last 15 blocks of the
 * selected chain, newest first, fed by the `blocks` WS channel (`recent`
 * payload, ~10s refresh). Ages re-render client-side every second so the
 * panel stays alive between broadcasts. All colors are theme CSS vars.
 */
export default function RecentBlocks({ blocks, chainLabel, stale }: RecentBlocksProps) {
  // 1s tick driving the Age column; independent of the ~10s WS cadence.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const emptyText = stale
    ? `No fresh blocks reported on ${chainLabel ?? 'this network'} in the last hour — chain data may be stale`
    : 'No blocks yet — waiting for the next broadcast…';

  return (
    <section
      aria-label="Recent blocks"
      className="bg-[var(--bg-card)] border border-[var(--border-card)] rounded-2xl p-4"
    >
      <h2 className="text-[14px] font-medium text-[var(--text-primary)] mb-2">
        Recent Blocks{chainLabel ? ` — ${chainLabel}` : ''}
      </h2>
      {!blocks || blocks.length === 0 ? (
        <div className="h-[120px] flex items-center justify-center text-center px-4 text-[12px] text-[var(--text-secondary)]">
          {emptyText}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px] tracking-[-0.15px]">
            <caption className="sr-only">
              Last {blocks.length} blocks on {chainLabel ?? 'the selected network'}, newest first
            </caption>
            <thead>
              <tr className="border-b border-[var(--border-subtle)]">
                {['Block', 'Hash', 'Miner', 'Txs', 'Gas Used', 'Age'].map(h => (
                  <th
                    key={h}
                    scope="col"
                    className="px-3 py-2 text-left text-[12px] font-semibold text-[var(--text-secondary)] whitespace-nowrap"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {blocks.map((b, idx) => {
                const seen = b.blockTs ?? b.firstSeenAt;
                const ageSec = seen ? (now - new Date(seen).getTime()) / 1000 : null;
                return (
                  <tr
                    key={`${b.number}-${b.hash ?? idx}`}
                    className="hover:bg-[var(--bg-hover)] transition-colors"
                  >
                    <td className="px-3 py-1.5 tabular-nums font-medium text-[var(--text-primary)] whitespace-nowrap">
                      #{b.number.toLocaleString()}
                    </td>
                    <td
                      className="px-3 py-1.5 font-mono text-[12px] text-[var(--text-secondary)] whitespace-nowrap"
                      title={b.hash ?? undefined}
                    >
                      {b.hash ? truncateMiddle(b.hash, 10, 8) : '—'}
                    </td>
                    <td
                      className="px-3 py-1.5 font-mono text-[12px] text-[var(--text-secondary)] whitespace-nowrap"
                      title={b.miner ?? undefined}
                    >
                      {b.miner ? truncateMiddle(b.miner, 8, 6) : '—'}
                    </td>
                    <td className="px-3 py-1.5 tabular-nums text-[var(--text-secondary)]">
                      {b.txCount ?? '—'}
                    </td>
                    <td className="px-3 py-1.5 tabular-nums text-[var(--text-secondary)] whitespace-nowrap">
                      {b.gasUsed != null ? formatCompactNumber(b.gasUsed) : '—'}
                    </td>
                    {/* aria-live="off": the age ticks every second — a polite
                        live region would re-announce it forever. */}
                    <td aria-live="off" className="px-3 py-1.5 tabular-nums text-[var(--text-secondary)] whitespace-nowrap">
                      {ageSec != null && Number.isFinite(ageSec) ? formatAge(ageSec) : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

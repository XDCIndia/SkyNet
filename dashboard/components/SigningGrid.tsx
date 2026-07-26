'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Grid3X3 } from 'lucide-react';
import { ErrorDisplay } from './ErrorDisplay';
import { fetchJson, errorStateFromException, type ApiErrorState } from '@/lib/api-client';
import { ICON_CARD } from '@/lib/design-tokens';

// Signing-grid visualization (Issue #672) — per-masternode matrix of the last
// N blocks (signed vs missed) from skynet.node_metrics. Color semantics match
// the gap-blocks feed: missed turns render critical/red, sealed slots
// success/green, unassigned slots neutral.

type SigningCellStatus = 'sealed' | 'missed' | 'idle';

interface SigningGridBlock {
  blockNumber: number;
  producer: string | null;
  expectedProducer: string | null;
  gapDetected: boolean;
}

interface SigningGridRow {
  address: string;
  xdcAddress: string;
  cells: SigningCellStatus[];
  sealedCount: number;
  missedCount: number;
  signRate: number | null;
}

interface SigningGridData {
  status: 'ok' | 'no_data';
  blocks: SigningGridBlock[];
  masternodes: SigningGridRow[];
  summary: {
    blockCount: number;
    masternodeCount: number;
    sealedSlots: number;
    missedSlots: number;
  };
  computedAt: string;
}

const CELL_STYLES: Record<SigningCellStatus, string> = {
  sealed: 'bg-[var(--success)]',
  missed: 'bg-[var(--critical)]',
  idle: 'bg-[var(--bg-hover)]',
};

function truncateAddress(addr: string, start = 8, end = 6): string {
  if (!addr) return '';
  if (addr.length <= start + end + 3) return addr;
  return `${addr.slice(0, start)}...${addr.slice(-end)}`;
}

function cellTooltip(
  status: SigningCellStatus,
  block: SigningGridBlock,
  row: SigningGridRow,
): string {
  const blockLabel = `Block #${block.blockNumber.toLocaleString()}`;
  if (status === 'sealed') {
    return `${blockLabel} — sealed by ${row.xdcAddress}`;
  }
  if (status === 'missed') {
    const actual = block.producer
      ? `sealed by ${truncateAddress('xdc' + block.producer.slice(2))}`
      : 'no block observed';
    return `${blockLabel} — MISSED (expected ${row.xdcAddress}, ${actual})`;
  }
  return `${blockLabel} — not assigned to ${truncateAddress(row.xdcAddress)}`;
}

export function SigningGrid({ grid }: { grid: SigningGridData }) {
  return (
    <div>
      {/* Legend — matches gap-block color semantics */}
      <div className="flex items-center gap-4 mb-4 text-xs text-[var(--text-tertiary)]">
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-none bg-[var(--success)]" /> Sealed
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-none bg-[var(--critical)]" /> Missed
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-none bg-[var(--bg-hover)]" /> Not assigned
        </span>
        <span className="ml-auto">
          Last {grid.summary.blockCount.toLocaleString()} blocks · oldest → newest
        </span>
      </div>

      <div className="overflow-x-auto">
        <div className="min-w-max space-y-1">
          {grid.masternodes.map((row) => (
            <div key={row.address} className="flex items-center gap-3">
              <Link
                href={`/masternodes/${row.xdcAddress}`}
                className="w-32 shrink-0 font-mono text-xs text-[var(--text-secondary)] hover:text-[var(--accent-blue)] transition-colors"
                title={row.xdcAddress}
              >
                {truncateAddress(row.xdcAddress)}
              </Link>
              <div className="flex items-center gap-[2px]">
                {row.cells.map((cell, i) => (
                  <span
                    key={grid.blocks[i]?.blockNumber ?? i}
                    className={`w-2 h-3.5 rounded-none ${CELL_STYLES[cell]}`}
                    title={grid.blocks[i] ? cellTooltip(cell, grid.blocks[i], row) : undefined}
                  />
                ))}
              </div>
              <span className="shrink-0 text-xs font-mono-nums text-[var(--text-tertiary)]">
                {row.sealedCount}/{row.sealedCount + row.missedCount}
                {row.signRate !== null && (
                  <span className={row.missedCount > 0 ? ' text-[var(--critical)]' : ' text-[var(--success)]'}>
                    {' '}({row.signRate}%)
                  </span>
                )}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function SigningGridPanel({
  blocks = 100,
  masternode,
  title = 'Signing Grid',
  description = 'Last blocks sealed vs missed per masternode',
}: {
  blocks?: number;
  /** 0x- or xdc-prefixed address — restricts the grid to one masternode. */
  masternode?: string;
  title?: string;
  description?: string;
}) {
  const [grid, setGrid] = useState<SigningGridData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiErrorState | null>(null);

  // useCallback keeps the retry handler stable so the ErrorDisplay retry
  // button can re-trigger a fetch outside the polling effect (#160).
  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ blocks: String(blocks) });
      if (masternode) params.append('masternode', masternode);
      const json = await fetchJson<{ success?: boolean; data?: SigningGridData }>(
        `/api/v1/consensus/signing-grid?${params}`
      );
      if (json.success && json.data) {
        setGrid(json.data);
        setError(null);
      } else {
        setError({ message: 'Signing grid unavailable.', code: 'NO_DATA', retryable: true });
      }
    } catch (err) {
      setError(errorStateFromException(err));
    } finally {
      setLoading(false);
    }
  }, [blocks, masternode]);

  useEffect(() => {
    load();
    const interval = setInterval(load, 60000);
    return () => clearInterval(interval);
  }, [load]);

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)]">
          <Grid3X3 className={ICON_CARD} />
        </div>
        <div>
          <h2 className="text-base font-medium text-[var(--text-primary)]">{title}</h2>
          <p className="text-xs text-[var(--text-secondary)]">{description}</p>
        </div>
      </div>

      {loading ? (
        <div className="space-y-2 animate-pulse">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="flex items-center gap-3">
              <div className="h-3 w-32 bg-[var(--bg-hover)] rounded-xl" />
              <div className="h-3.5 flex-1 bg-[var(--bg-hover)] rounded-xl" />
            </div>
          ))}
        </div>
      ) : error || !grid ? (
        <ErrorDisplay
          error={error ?? 'Signing grid unavailable.'}
          compact
          onRetry={load}
          hint="Retrying automatically."
        />
      ) : grid.status === 'no_data' || grid.masternodes.length === 0 ? (
        <div className="text-center py-8 text-[var(--text-secondary)]">
          {masternode
            ? 'No sealing activity recorded for this masternode in the observed window'
            : 'No block producer data recorded yet'}
        </div>
      ) : (
        <SigningGrid grid={grid} />
      )}
    </div>
  );
}

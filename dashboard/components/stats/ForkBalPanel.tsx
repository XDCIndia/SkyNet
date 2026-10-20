'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { GitBranch } from 'lucide-react';

interface Upgrade {
  name: string;
  alias?: string;
  block: number | null;
  status: 'active' | 'scheduled' | 'not-scheduled' | 'unknown';
}
interface ForksPayload {
  label: string;
  tip: number | null;
  active: Upgrade | null;
  next: Upgrade | null;
  schedule: Upgrade[] | null;
}
interface BalPayload {
  amsterdamBlock: number;
  blocks: { number: number; state: 'present' | 'missing' | 'pre-fork'; balHash: string | null }[];
  summary: Record<'present' | 'missing' | 'pre-fork', number>;
}

const BAL_STATE_CLASS: Record<string, string> = {
  present: 'bg-[var(--success)]',
  missing: 'bg-[var(--critical)]',
  'pre-fork': 'bg-[var(--border-subtle)]',
};

const forkName = (u: Upgrade) => (u.alias ? `${u.alias} (${u.name})` : u.name);

/**
 * Active + next fork and the EIP-7928 "BAL present" strip for one chain (#1192
 * G2/G3). Renders nothing for chains without a fork schedule. A missing BAL
 * source is shown as unmeasured, never as zero.
 */
export default function ForkBalPanel({ chainId, chainLabel }: { chainId: number; chainLabel: string }) {
  const [forks, setForks] = useState<ForksPayload | null>(null);
  const [bal, setBal] = useState<BalPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setForks(null);
    setBal(null);
    setError(null);
    Promise.all([
      fetch(`/api/v1/stats/forks?chainId=${chainId}`).then((r) => r.json()),
      fetch(`/api/v1/stats/bal-presence?chainId=${chainId}&limit=200`).then((r) => r.json()),
    ])
      .then(([f, b]) => {
        if (cancelled) return;
        if (!f.success) throw new Error(f.error || 'fork request failed');
        setForks(f.data);
        setBal(b.success ? b.data : null);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [chainId]);

  if (error) {
    return (
      <p role="alert" className="text-sm text-[var(--critical)]">
        {error}
      </p>
    );
  }
  if (!forks || !forks.schedule) return null;

  // Oldest first so the strip reads left (old) to right (new).
  const strip = bal ? [...bal.blocks].reverse() : [];

  return (
    <section aria-label="Fork schedule" className="card-xdc">
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <div className="flex items-center gap-2">
          <GitBranch className="w-4 h-4 text-[var(--accent-blue)]" aria-hidden="true" />
          <h2 className="text-base font-medium text-[var(--text-primary)]">Forks</h2>
        </div>
        <span className="text-xs text-[var(--text-secondary)]">{chainLabel}</span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">Active fork</h3>
          {forks.active ? (
            <p className="text-sm text-[var(--text-primary)]">
              {forkName(forks.active)}
              <span className="text-[var(--text-tertiary)]"> · from block {forks.active.block?.toLocaleString()}</span>
            </p>
          ) : (
            <p className="text-sm text-[var(--text-tertiary)]">Unmeasured (no chain tip observed)</p>
          )}
        </div>
        <div>
          <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">Next fork</h3>
          {forks.next ? (
            <p className="text-sm text-[var(--text-primary)]">
              {forkName(forks.next)}
              <span className="text-[var(--text-tertiary)]">
                {' '}
                · block {forks.next.block?.toLocaleString()}
                {forks.tip != null && forks.next.block != null
                  ? ` (${(forks.next.block - forks.tip).toLocaleString()} to go)`
                  : ''}
              </span>
            </p>
          ) : (
            <p className="text-sm text-[var(--text-tertiary)]">None scheduled</p>
          )}
        </div>
      </div>

      {bal && (
        <div className="mt-4">
          <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wide mb-1">
            BAL present (EIP-7928, last {strip.length} blocks)
          </h3>
          {strip.length === 0 ? (
            <p className="text-sm text-[var(--text-tertiary)]">
              Unmeasured: no headers recorded yet (BalPresence job off or no RPC configured for this chain).
            </p>
          ) : (
            <>
              <div
                role="img"
                aria-label={`BAL present on ${bal.summary.present} blocks, missing on ${bal.summary.missing}, pre-fork ${bal.summary['pre-fork']}`}
                className="flex gap-px h-4"
              >
                {strip.map((b) => (
                  <span
                    key={b.number}
                    title={`Block ${b.number.toLocaleString()}: ${b.state}${b.balHash ? ` · ${b.balHash}` : ''}`}
                    className={`flex-1 min-w-px ${BAL_STATE_CLASS[b.state]}`}
                  />
                ))}
              </div>
              <p className="mt-1 text-xs text-[var(--text-tertiary)]">
                {bal.summary.present} with BAL · {bal.summary.missing} missing · {bal.summary['pre-fork']} before
                Amsterdam (block {bal.amsterdamBlock.toLocaleString()})
              </p>
            </>
          )}
        </div>
      )}

      <p className="mt-3 text-xs">
        <Link href={`/network/upgrades?net=${chainId}`} className="text-[var(--accent-blue)] hover:underline">
          Full upgrade schedule
        </Link>
      </p>
    </section>
  );
}

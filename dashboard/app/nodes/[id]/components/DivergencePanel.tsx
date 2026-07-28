'use client';

import { useEffect, useState } from 'react';
import { GitCompareArrows, CheckCircle2, AlertTriangle, XCircle } from 'lucide-react';

interface ClientHead {
  client_type: string;
  client_version: string | null;
  block_height: string | null;
  head_hash: string | null;
  updated_at: string;
}

interface DivergenceData {
  state: 'agree' | 'lagging' | 'diverged';
  heightSpread: number;
  clients: ClientHead[];
}

const STATE_STYLE = {
  agree:    { badge: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20',    icon: CheckCircle2,  label: 'AGREE' },
  lagging:  { badge: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',    icon: AlertTriangle, label: 'LAGGING' },
  diverged: { badge: 'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20', icon: XCircle,       label: 'DIVERGED' },
} as const;

/**
 * Issue #474 — per-node multi-client divergence panel.
 * Hides when the node reports fewer than 2 clients.
 */
export default function DivergencePanel({ nodeId }: { nodeId: string }) {
  const [data, setData] = useState<DivergenceData | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const res = await fetch(`/api/v1/nodes/${nodeId}/divergence`);
        if (!cancelled && res.ok) {
          setData(await res.json());
        }
      } catch {
        // panel stays hidden
      } finally {
        if (!cancelled) setLoaded(true);
      }
    }

    load();
    const interval = setInterval(load, 60_000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [nodeId]);

  if (!loaded || !data || data.clients.length < 2) return null;

  const style = STATE_STYLE[data.state];
  const StateIcon = style.icon;
  const short = (hash: string | null) => (hash ? `${hash.slice(0, 12)}…` : '—');

  return (
    <div className={`card-xdc ${data.state === 'diverged' ? 'border-[var(--critical)]/30' : ''}`}>
      <div className="flex items-center gap-3 mb-5">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
          <GitCompareArrows className="w-5 h-5 text-[var(--accent-blue)]" />
        </div>
        <div>
          <h2 className="text-lg font-semibold">Client Divergence</h2>
          <p className="text-xs text-[var(--text-muted)]">Head-hash comparison across this node&apos;s clients</p>
        </div>
        <div className="ml-auto">
          <span className={`flex items-center gap-1.5 px-3 py-1.5 border rounded-lg text-sm font-semibold ${style.badge}`}>
            <StateIcon className="w-4 h-4" />
            {style.label}
          </span>
        </div>
      </div>

      {data.state === 'lagging' && (
        <div className="mb-4 px-4 py-3 rounded-lg bg-[var(--warning)]/5 border border-[var(--warning)]/20 text-sm text-[var(--warning)]">
          Client heights spread by {data.heightSpread} blocks
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs uppercase text-[var(--text-muted)] tracking-wider">
              <th className="pb-2 pr-4">Client</th>
              <th className="pb-2 pr-4">Version</th>
              <th className="pb-2 pr-4 text-right">Height</th>
              <th className="pb-2">Head Hash</th>
            </tr>
          </thead>
          <tbody>
            {data.clients.map((c) => (
              <tr key={c.client_type} className="border-t border-white/5">
                <td className="py-2.5 pr-4 font-medium">{c.client_type}</td>
                <td className="py-2.5 pr-4 text-[var(--text-muted)] font-mono text-xs">{c.client_version ?? '—'}</td>
                <td className="py-2.5 pr-4 text-right font-mono">{c.block_height ?? '—'}</td>
                <td className="py-2.5 font-mono text-xs">{short(c.head_hash)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

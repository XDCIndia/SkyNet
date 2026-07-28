'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ShieldAlert, AlertTriangle, Clock } from 'lucide-react';

interface AtRiskNode {
  nodeId: string;
  nodeName: string;
  coinbase: string | null;
  penaltyRisk: 'watch' | 'warning' | 'critical';
  missRate: number | null;
  epochsUntilPenalty: number | null;
  reason: string | null;
}

const RISK_BADGE: Record<string, string> = {
  critical: 'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20',
  warning:  'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
  watch:    'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20',
};

/**
 * Issue #471 — fleet-wide "At-Risk Masternodes" panel.
 * Renders nothing when no node is above the 'none' risk level.
 */
export default function AtRiskPanel() {
  const router = useRouter();
  const [atRisk, setAtRisk] = useState<AtRiskNode[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const res = await fetch('/api/v1/fleet/at-risk');
        if (!cancelled && res.ok) {
          const json = await res.json();
          setAtRisk(json.atRisk ?? []);
        }
      } catch {
        // panel stays hidden on failure
      } finally {
        if (!cancelled) setLoaded(true);
      }
    }

    load();
    const interval = setInterval(load, 60_000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  if (!loaded || atRisk.length === 0) return null;

  return (
    <div className="card-xdc border-[var(--warning)]/20">
      <div className="flex items-center gap-3 mb-5">
        <div className="w-10 h-10 rounded-xl bg-[var(--warning)]/10 flex items-center justify-center">
          <ShieldAlert className="w-5 h-5 text-[var(--warning)]" />
        </div>
        <div>
          <h2 className="text-lg font-semibold text-[var(--text-primary)]">At-Risk Masternodes</h2>
          <p className="text-xs text-[var(--text-muted)]">{atRisk.length} node{atRisk.length !== 1 ? 's' : ''} trending toward penalty</p>
        </div>
      </div>

      <div className="space-y-2">
        {atRisk.map((node) => (
          <button
            key={node.nodeId}
            onClick={() => router.push(`/nodes/${node.nodeId}`)}
            className="w-full flex items-center gap-4 px-4 py-3 rounded-lg bg-white/5 border border-white/10 hover:bg-white/10 transition-colors text-left"
          >
            <span className={`px-2.5 py-1 text-xs font-bold rounded border uppercase ${RISK_BADGE[node.penaltyRisk] ?? RISK_BADGE.watch}`}>
              {node.penaltyRisk}
            </span>

            <div className="flex-1 min-w-0">
              <div className="font-medium truncate">{node.nodeName}</div>
              {node.reason && (
                <div className="text-xs text-[var(--text-muted)] truncate">{node.reason}</div>
              )}
            </div>

            {node.missRate !== null && (
              <div className="text-right shrink-0">
                <div className="text-sm font-mono font-semibold">{(node.missRate * 100).toFixed(1)}%</div>
                <div className="text-[10px] text-[var(--text-muted)] uppercase">miss rate</div>
              </div>
            )}

            {node.epochsUntilPenalty !== null && (
              <div className="text-right shrink-0 flex items-center gap-1.5 text-[var(--warning)]">
                <Clock className="w-4 h-4" />
                <div>
                  <div className="text-sm font-mono font-semibold">~{node.epochsUntilPenalty.toFixed(1)}</div>
                  <div className="text-[10px] text-[var(--text-muted)] uppercase">epochs left</div>
                </div>
              </div>
            )}

            {node.penaltyRisk === 'critical' && (
              <AlertTriangle className="w-4 h-4 text-[var(--critical)] animate-pulse shrink-0" />
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

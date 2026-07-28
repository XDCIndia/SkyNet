'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Hourglass } from 'lucide-react';

interface StallForecast {
  nodeId: string;
  nodeName: string;
  level: 'watch' | 'predicted';
  stallEtaMinutes: number | null;
  confidence: 'low' | 'medium' | 'high';
  reasons: string[];
}

/**
 * Issue #478 — fleet-wide "predicted stalls" panel.
 * Renders nothing when no open forecast episodes exist.
 */
export default function PredictedStallsPanel() {
  const router = useRouter();
  const [forecasts, setForecasts] = useState<StallForecast[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const res = await fetch('/api/v1/fleet/stall-forecasts');
        if (!cancelled && res.ok) {
          const json = await res.json();
          setForecasts(json.forecasts ?? []);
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
  }, []);

  if (!loaded || forecasts.length === 0) return null;

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-3 mb-5">
        <div className="w-10 h-10 rounded-xl bg-[var(--warning)]/10 flex items-center justify-center">
          <Hourglass className="w-5 h-5 text-[var(--warning)]" />
        </div>
        <div>
          <h2 className="text-lg font-semibold text-[var(--text-primary)]">Predicted Stalls</h2>
          <p className="text-xs text-[var(--text-muted)]">{forecasts.length} node{forecasts.length !== 1 ? 's' : ''} trending toward a stall</p>
        </div>
      </div>

      <div className="space-y-2">
        {forecasts.map((f) => {
          const eta = f.stallEtaMinutes;
          const etaText = eta === null ? '—'
            : eta >= 60 ? `~${(eta / 60).toFixed(1)}h`
            : `~${eta}min`;
          return (
            <button
              key={f.nodeId}
              onClick={() => router.push(`/nodes/${f.nodeId}`)}
              className="w-full flex items-center gap-4 px-4 py-3 rounded-lg bg-white/5 border border-white/10 hover:bg-white/10 transition-colors text-left"
            >
              <span className={`px-2.5 py-1 text-xs font-bold rounded border uppercase ${
                f.level === 'predicted'
                  ? 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20'
                  : 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20'
              }`}>
                {f.level}
              </span>

              <div className="flex-1 min-w-0">
                <div className="font-medium truncate">{f.nodeName}</div>
                {f.reasons[0] && (
                  <div className="text-xs text-[var(--text-muted)] truncate">{f.reasons[0]}</div>
                )}
              </div>

              <div className="text-right shrink-0">
                <div className="text-sm font-mono font-semibold">{etaText}</div>
                <div className="text-[10px] text-[var(--text-muted)] uppercase">stall ETA</div>
              </div>

              <div className="text-right shrink-0 w-16">
                <div className="text-xs text-[var(--text-muted)]">{f.confidence}</div>
                <div className="text-[10px] text-[var(--text-muted)] uppercase">confidence</div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

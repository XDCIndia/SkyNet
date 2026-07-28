'use client';

import { useEffect, useState } from 'react';
import { Hourglass, AlertTriangle, Activity } from 'lucide-react';

interface Forecast {
  level: 'watch' | 'predicted';
  stallEtaMinutes: number | null;
  confidence: 'low' | 'medium' | 'high';
  reasons: string[];
  signals: {
    healthSlopePerHour: number | null;
    diskFillGbPerHour: number | null;
    peerDecayPerHour: number | null;
  };
  predictedAt: string;
}

/**
 * Issue #478 — stall forecast card. Hides when there's no open episode.
 */
export default function ForecastPanel({ nodeId }: { nodeId: string }) {
  const [forecast, setForecast] = useState<Forecast | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const res = await fetch(`/api/v1/nodes/${nodeId}/forecast`);
        if (!cancelled && res.ok) {
          const json = await res.json();
          setForecast(json.forecast ?? null);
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

  if (!loaded || !forecast) return null;

  const isPredicted = forecast.level === 'predicted';
  const eta = forecast.stallEtaMinutes;
  const etaText = eta === null ? null
    : eta >= 60 ? `~${(eta / 60).toFixed(1)}h`
    : `~${eta}min`;

  return (
    <div className={`card-xdc ${isPredicted ? 'border-[var(--warning)]/30' : ''}`}>
      <div className="flex items-center gap-3 mb-4">
        <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${
          isPredicted ? 'bg-[var(--warning)]/10' : 'bg-[var(--accent-blue)]/10'
        }`}>
          <Hourglass className={`w-5 h-5 ${isPredicted ? 'text-[var(--warning)]' : 'text-[var(--accent-blue)]'}`} />
        </div>
        <div>
          <h2 className="text-lg font-semibold">Stall Forecast</h2>
          <p className="text-xs text-[var(--text-muted)]">Predictive trend analysis (confidence: {forecast.confidence})</p>
        </div>
        <div className="ml-auto">
          <span className={`flex items-center gap-1.5 px-3 py-1.5 border rounded-lg text-sm font-semibold ${
            isPredicted
              ? 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20'
              : 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20'
          }`}>
            {isPredicted && <AlertTriangle className="w-4 h-4" />}
            {isPredicted ? `STALL ${etaText ?? 'PREDICTED'}` : 'WATCH'}
          </span>
        </div>
      </div>

      <div className="space-y-2">
        {forecast.reasons.map((reason, i) => (
          <div key={i} className="flex items-center gap-2 px-4 py-2.5 rounded-lg bg-white/5 border border-white/10 text-sm">
            <Activity className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
            {reason}
          </div>
        ))}
      </div>
    </div>
  );
}

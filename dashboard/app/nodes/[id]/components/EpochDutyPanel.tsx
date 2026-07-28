'use client';

import { useEffect, useState } from 'react';
import { ShieldAlert, ShieldCheck, AlertTriangle, Clock } from 'lucide-react';

interface EpochDutyRow {
  epoch: number;
  in_set: boolean | null;
  assigned: number;
  sealed: number;
  missed: number;
  clock_offset_ms: number | null;
  updated_at: string;
}

interface PenaltyRisk {
  penaltyRisk: 'none' | 'watch' | 'warning' | 'critical';
  missRate: number | null;
  epochsUntilPenalty: number | null;
  reason: string | null;
}

interface EpochDutyPanelProps {
  nodeId: string;
}

const RISK_STYLES: Record<string, { badge: string; icon: typeof ShieldCheck; label: string }> = {
  none:     { badge: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20',     icon: ShieldCheck,   label: 'NO RISK' },
  watch:    { badge: 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20', icon: Clock, label: 'WATCH' },
  warning:  { badge: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',     icon: AlertTriangle, label: 'WARNING' },
  critical: { badge: 'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20',  icon: ShieldAlert,   label: 'CRITICAL' },
};

export default function EpochDutyPanel({ nodeId }: EpochDutyPanelProps) {
  const [epochs, setEpochs] = useState<EpochDutyRow[]>([]);
  const [risk, setRisk] = useState<PenaltyRisk | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const [dutyRes, riskRes] = await Promise.all([
          fetch(`/api/v1/nodes/${nodeId}/epoch-duty?limit=10`),
          fetch(`/api/v1/nodes/${nodeId}/penalty-risk`),
        ]);
        if (cancelled) return;
        if (dutyRes.ok) {
          const dutyJson = await dutyRes.json();
          setEpochs(dutyJson.epochs ?? []);
        }
        if (riskRes.ok) {
          setRisk(await riskRes.json());
        }
      } catch {
        // panel stays hidden on fetch failure
      } finally {
        if (!cancelled) setLoaded(true);
      }
    }

    load();
    const interval = setInterval(load, 60_000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [nodeId]);

  // Render nothing until we know the node actually reports epoch duty
  if (!loaded || epochs.length === 0) return null;

  const riskLevel = risk?.penaltyRisk ?? 'none';
  const riskStyle = RISK_STYLES[riskLevel] ?? RISK_STYLES.none!;
  const RiskIcon = riskStyle.icon;
  const current = epochs[0];

  return (
    <div className="card-xdc">
      {/* Header */}
      <div className="flex items-center gap-3 mb-5">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center">
          <ShieldCheck className="w-5 h-5 text-[var(--accent-blue)]" />
        </div>
        <div>
          <h2 className="text-lg font-semibold">Sealing Duty</h2>
          <p className="text-xs text-[var(--text-muted)]">Per-epoch slot accountability &amp; penalty risk</p>
        </div>

        {/* Penalty risk badge */}
        <div className="ml-auto">
          <span className={`flex items-center gap-1.5 px-3 py-1.5 border rounded-lg text-sm font-semibold ${riskStyle.badge}`}>
            <RiskIcon className="w-4 h-4" />
            {riskStyle.label}
          </span>
        </div>
      </div>

      {/* Risk reason / ETA */}
      {risk && riskLevel !== 'none' && risk.reason && (
        <div className="mb-4 px-4 py-3 rounded-lg bg-white/5 border border-white/10 text-sm">
          <div>{risk.reason}</div>
          {risk.epochsUntilPenalty !== null && (
            <div className="mt-1 text-[var(--warning)] font-medium">
              ~{risk.epochsUntilPenalty.toFixed(1)} epochs until penalty at current trend
            </div>
          )}
        </div>
      )}

      {/* Current epoch stats */}
      {current && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-5">
          <div className="bg-white/5 rounded-xl p-4 border border-white/5">
            <div className="text-[12px] uppercase text-[var(--text-muted)] font-medium tracking-wider mb-1">Epoch</div>
            <div className="text-xl font-bold font-mono">{current.epoch}</div>
          </div>
          <div className="bg-white/5 rounded-xl p-4 border border-white/5">
            <div className="text-[12px] uppercase text-[var(--text-muted)] font-medium tracking-wider mb-1">Assigned</div>
            <div className="text-xl font-bold font-mono">{current.assigned}</div>
          </div>
          <div className="bg-white/5 rounded-xl p-4 border border-white/5">
            <div className="text-[12px] uppercase text-[var(--text-muted)] font-medium tracking-wider mb-1">Sealed</div>
            <div className="text-xl font-bold font-mono text-[var(--success)]">{current.sealed}</div>
          </div>
          <div className="bg-white/5 rounded-xl p-4 border border-white/5">
            <div className="text-[12px] uppercase text-[var(--text-muted)] font-medium tracking-wider mb-1">Missed</div>
            <div className={`text-xl font-bold font-mono ${current.missed > 0 ? 'text-[var(--critical)]' : ''}`}>{current.missed}</div>
          </div>
        </div>
      )}

      {/* Clock skew — >2000ms risks missing sealing slots */}
      {current?.clock_offset_ms != null && (
        <div className={`mb-5 flex items-center gap-2 px-4 py-2.5 rounded-lg border text-sm ${
          Math.abs(current.clock_offset_ms) > 2000
            ? 'bg-[var(--critical)]/5 border-[var(--critical)]/20 text-[var(--critical)]'
            : 'bg-white/5 border-white/10 text-[var(--text-secondary)]'
        }`}>
          <Clock className="w-4 h-4" />
          <span>
            Clock offset: <span className="font-mono font-medium">{current.clock_offset_ms > 0 ? '+' : ''}{current.clock_offset_ms}ms</span>
            {Math.abs(current.clock_offset_ms) > 2000 && ' — sealing-slot risk, resync NTP'}
          </span>
        </div>
      )}

      {/* Epoch timeline strip (current + past epochs, oldest → newest) */}
      <div>
        <div className="text-[12px] uppercase text-[var(--text-muted)] font-medium tracking-wider mb-2">Epoch History</div>
        <div className="flex items-end gap-1.5">
          {[...epochs].reverse().map((e) => {
            const total = Math.max(e.assigned, 1);
            const sealedPct = (e.sealed / total) * 100;
            const missedPct = (e.missed / total) * 100;
            return (
              <div
                key={e.epoch}
                className="flex-1 group relative"
                title={`Epoch ${e.epoch}: ${e.sealed}/${e.assigned} sealed, ${e.missed} missed`}
              >
                <div className="h-16 rounded-md bg-white/5 border border-white/10 overflow-hidden flex flex-col justify-end">
                  {e.missed > 0 && (
                    <div className="bg-[var(--critical)]/70 w-full" style={{ height: `${missedPct}%` }} />
                  )}
                  <div className="bg-[var(--success)]/70 w-full" style={{ height: `${sealedPct}%` }} />
                </div>
                <div className="mt-1 text-center text-[10px] text-[var(--text-muted)] font-mono truncate">
                  {e.epoch}
                </div>
              </div>
            );
          })}
        </div>
        <div className="flex items-center gap-4 mt-3 text-xs text-[var(--text-muted)]">
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-[var(--success)]/70 inline-block" /> Sealed
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-[var(--critical)]/70 inline-block" /> Missed
          </span>
        </div>
      </div>
    </div>
  );
}

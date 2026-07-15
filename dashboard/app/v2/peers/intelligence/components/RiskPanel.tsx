import { AlertCircle, AlertTriangle, ShieldAlert, Network } from 'lucide-react';
import { PeerIntelligenceRisk, statusColor } from '@/lib/types/peer-intelligence';

interface RiskPanelProps {
  risks: PeerIntelligenceRisk[];
  hasEdges?: boolean;
}

const ICONS: Record<PeerIntelligenceRisk['type'], typeof AlertCircle> = {
  isolation: ShieldAlert,
  concentration: Network,
  subnet: AlertTriangle,
  asn: AlertCircle,
};

const LABELS: Record<PeerIntelligenceRisk['type'], string> = {
  isolation: 'Isolation',
  concentration: 'Dependency',
  subnet: 'Subnet',
  asn: 'ASN',
};

export function RiskPanel({ risks, hasEdges = true }: RiskPanelProps & { hasEdges?: boolean }) {
  if (risks.length === 0) {
    return (
      <div className="space-y-3">
        <div className="rounded-2xl border border-[rgba(34,197,94,0.25)] bg-[rgba(34,197,94,0.08)] p-5 text-sm text-[var(--success)]">
          No peer intelligence risks detected. The mesh looks healthy.
        </div>
        {!hasEdges && (
          <div className="rounded-2xl border border-[rgba(245,158,11,0.18)] bg-[rgba(245,158,11,0.06)] p-4 text-xs text-[var(--warning)]">
            No shared peer connections were detected between managed nodes, so dependency and bridge-node risks cannot be evaluated. Ensure peer snapshots include overlapping peers or multiple nodes are connected to the same external network.
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2.5">
      {risks.map((risk, i) => {
        const Icon = ICONS[risk.type];
        const color = statusColor(risk.severity);
        return (
          <div
            key={i}
            className="flex items-start gap-3 rounded-xl border p-4"
            style={{
              background: `${color}08`,
              borderColor: `${color}25`,
            }}
          >
            <Icon className="w-5 h-5 shrink-0 mt-0.5" style={{ color }} />
            <div className="flex-1">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-xs font-bold uppercase tracking-wider" style={{ color }}>
                  {LABELS[risk.type]} · {risk.severity}
                </span>
              </div>
              <div className="text-sm text-[var(--text-secondary)]">{risk.message}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

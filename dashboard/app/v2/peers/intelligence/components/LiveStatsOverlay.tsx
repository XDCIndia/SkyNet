import {
  PeerIntelligenceResponse,
  PeerIntelligenceNode,
} from '@/lib/types/peer-intelligence';
import {
  Globe,
  Network,
  Users,
  Activity,
  MapPin,
  Shield,
} from 'lucide-react';

interface LiveStatsOverlayProps {
  data: PeerIntelligenceResponse;
}

function fleetStatusCounts(nodes: PeerIntelligenceNode[]) {
  const fleet = nodes.filter((n) => n.isFleet);
  return {
    active: fleet.filter((n) => n.isolationRisk === 'low').length,
    syncing: fleet.filter((n) => n.isolationRisk === 'medium').length,
    degraded: fleet.filter((n) => n.isolationRisk === 'high').length,
  };
}

function uniqueCountries(nodes: PeerIntelligenceNode[]) {
  const countries = new Set<string>();
  nodes.forEach((n) => {
    if (n.geo?.country) countries.add(n.geo.country);
  });
  return countries.size;
}

export function LiveStatsOverlay({ data }: LiveStatsOverlayProps) {
  const status = fleetStatusCounts(data.nodes);

  return (
    <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3 mb-6">
      <div className="glass-card p-4 rounded-xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]">
        <div className="flex items-center gap-2 mb-2">
          <Globe className="w-4 h-4 text-[var(--accent-blue)]" />
          <span className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">Total Nodes</span>
        </div>
        <div className="text-2xl font-bold text-[var(--text-primary)]">{data.summary.totalManagedNodes}</div>
      </div>

      <div className="glass-card p-4 rounded-xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]">
        <div className="flex items-center gap-2 mb-2">
          <Network className="w-4 h-4 text-[var(--success)]" />
          <span className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">Connections</span>
        </div>
        <div className="text-2xl font-bold text-[var(--text-primary)]">{data.summary.totalObservedPeers}</div>
      </div>

      <div className="glass-card p-4 rounded-xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]">
        <div className="flex items-center gap-2 mb-2">
          <Users className="w-4 h-4 text-[var(--warning)]" />
          <span className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">Avg Peers</span>
        </div>
        <div className="text-2xl font-bold text-[var(--text-primary)]">{data.summary.avgPeersPerNode}</div>
      </div>

      <div className="glass-card p-4 rounded-xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]">
        <div className="flex items-center gap-2 mb-2">
          <MapPin className="w-4 h-4 text-[var(--accent-blue)]" />
          <span className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">Countries</span>
        </div>
        <div className="text-2xl font-bold text-[var(--text-primary)]">{uniqueCountries(data.nodes)}</div>
      </div>

      <div className="glass-card p-4 rounded-xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]">
        <div className="flex items-center gap-2 mb-2">
          <Shield className="w-4 h-4 text-[var(--success)]" />
          <span className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">Health Score</span>
        </div>
        <div className="text-2xl font-bold text-[var(--text-primary)]">
          {100 - data.summary.isolationRiskScore}
        </div>
      </div>

      <div className="glass-card p-4 rounded-xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]">
        <div className="flex items-center gap-2 mb-2">
          <Activity className="w-4 h-4 text-[var(--accent-blue)]" />
          <span className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">Status</span>
        </div>
        <div className="flex gap-2 text-xs font-semibold">
          <span className="text-[var(--success)]">{status.active} healthy</span>
          <span className="text-[var(--warning)]">{status.syncing} sync</span>
          <span className="text-[var(--critical)]">{status.degraded} risk</span>
        </div>
      </div>
    </div>
  );
}

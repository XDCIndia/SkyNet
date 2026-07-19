import {
  PeerIntelligenceResponse,
  scoreToStatus,
  statusColor,
} from '@/lib/types/peer-intelligence';

interface DiversityCardsProps {
  summary: PeerIntelligenceResponse['summary'];
}

function Card({
  label,
  value,
  sub,
  color,
  muted,
}: {
  label: string;
  value: string | number;
  sub?: string;
  color: string;
  muted?: boolean;
}) {
  return (
    <div className={`relative rounded-2xl border p-5 overflow-hidden ${muted ? 'border-[rgba(255,255,255,0.05)] bg-[rgba(255,255,255,0.02)]' : 'border-[rgba(255,255,255,0.08)] bg-[rgba(255,255,255,0.03)]'}`}>
      <div className="absolute inset-x-0 top-0 h-0.5" style={{ background: color }} />
      <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)] mb-1">
        {label}
      </div>
      <div className={`text-3xl font-extrabold ${muted ? 'text-[var(--text-muted)]' : 'text-[var(--text-primary)]'}`}>{value}</div>
      {sub && <div className="text-xs text-[var(--text-muted)] mt-1">{sub}</div>}
    </div>
  );
}

export function DiversityCards({ summary }: DiversityCardsProps) {
  const hasSubnetData = summary.subnetDiversityScore > 0;
  const hasAsnData = summary.asnDiversityScore > 0;

  return (
    <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
      <Card label="Managed Nodes" value={summary.totalManagedNodes} color="#0AD4FF" />
      <Card label="Observed Peers" value={summary.totalObservedPeers} color="#3B82F6" />
      <Card label="Avg Peers/Node" value={summary.avgPeersPerNode} color="#60A5FA" />
      <Card
        label="Subnet Diversity"
        value={hasSubnetData ? `${summary.subnetDiversityScore}%` : 'N/A'}
        sub={hasSubnetData ? scoreToStatus(summary.subnetDiversityScore) + ' risk' : 'No remote IP data'}
        color={hasSubnetData ? statusColor(scoreToStatus(summary.subnetDiversityScore)) : '#64748B'}
        muted={!hasSubnetData}
      />
      <Card
        label="ASN Diversity"
        value={hasAsnData ? `${summary.asnDiversityScore}%` : 'N/A'}
        sub={hasAsnData ? scoreToStatus(summary.asnDiversityScore) + ' risk' : 'No ASN data'}
        color={hasAsnData ? statusColor(scoreToStatus(summary.asnDiversityScore)) : '#64748B'}
        muted={!hasAsnData}
      />
      <Card
        label="Dependency Risk"
        value={`${summary.dependencyConcentrationScore}%`}
        sub={scoreToStatus(summary.dependencyConcentrationScore) + ' risk'}
        color={statusColor(scoreToStatus(summary.dependencyConcentrationScore))}
      />
    </div>
  );
}

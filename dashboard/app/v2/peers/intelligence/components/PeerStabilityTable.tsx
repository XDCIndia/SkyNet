import { PeerIntelligenceNode, statusColor } from '@/lib/types/peer-intelligence';

interface PeerStabilityTableProps {
  nodes: PeerIntelligenceNode[];
  selectedNodeId?: string | null;
  onSelectNode?: (id: string) => void;
}

export function PeerStabilityTable({
  nodes,
  selectedNodeId,
  onSelectNode,
}: PeerStabilityTableProps) {
  return (
    <div className="rounded-2xl border border-[rgba(255,255,255,0.08)] bg-[rgba(255,255,255,0.03)] overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-[rgba(255,255,255,0.04)] text-[var(--text-secondary)] text-xs uppercase tracking-wider">
            <tr>
              <th className="text-left px-4 py-3 font-semibold">Node</th>
              <th className="text-left px-4 py-3 font-semibold">Client</th>
              <th className="text-center px-4 py-3 font-semibold">Peers</th>
              <th className="text-center px-4 py-3 font-semibold">Connections</th>
              <th className="text-center px-4 py-3 font-semibold">Centrality</th>
              <th className="text-center px-4 py-3 font-semibold">Risk</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[rgba(255,255,255,0.05)]">
            {nodes.map((n) => {
              const riskColor = statusColor(n.isolationRisk);
              const isSelected = selectedNodeId === n.id;
              return (
                <tr
                  key={n.id}
                  onClick={() => onSelectNode?.(n.id)}
                  className={`transition-colors cursor-pointer ${
                    isSelected ? 'bg-[rgba(10,212,255,0.12)]' : 'hover:bg-[rgba(255,255,255,0.04)]'
                  }`}
                >
                  <td className="px-4 py-3 font-semibold text-[var(--text-primary)]">{n.name}</td>
                  <td className="px-4 py-3 text-[var(--text-secondary)] capitalize">{n.clientType}</td>
                  <td className="px-4 py-3 text-center text-[var(--text-primary)]">{n.peerCount}</td>
                  <td className="px-4 py-3 text-center text-[var(--text-primary)]">{n.degree}</td>
                  <td className="px-4 py-3 text-center text-[var(--text-primary)]">{n.betweenness}%</td>
                  <td className="px-4 py-3 text-center">
                    <span
                      className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide"
                      style={{
                        background: `${riskColor}15`,
                        color: riskColor,
                        border: `1px solid ${riskColor}30`,
                      }}
                    >
                      {n.isolationRisk}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

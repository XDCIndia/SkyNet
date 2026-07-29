'use client';

import {
  Activity,
  Boxes,
  Share2,
  Zap,
  HeartPulse,
  BarChart3,
  MessageSquare,
} from 'lucide-react';
import { Sparkline } from '@/components/charts/Sparkline';
import { ICON_CARD } from '@/lib/design-tokens';

interface BentoGridProps {
  totalNodes?: number;
  healthyNodes?: number;
  healthScore?: number;
  totalPeers?: number;
  clientDistribution?: { type: string; count: number; color: string }[];
}

function BentoCard({
  tag,
  icon,
  title,
  description,
  colSpan = 4,
  widget,
}: {
  tag: string;
  icon: React.ReactNode;
  title: string;
  description: string;
  colSpan?: number;
  widget?: React.ReactNode;
}) {
  return (
    <div
      className={`card-raised group relative overflow-hidden ${
        colSpan === 5 ? 'lg:col-span-5' : colSpan === 7 ? 'lg:col-span-7' : 'lg:col-span-4'
      }`}
    >
      {/* Hover top border */}
      <div
        className="absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-[var(--accent-blue)] to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-300"
      />
      <div className="relative z-10 flex flex-col h-full">
        <div className="flex items-start justify-between mb-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center text-[var(--accent-blue)] group-hover:bg-[var(--accent-blue)]/20 transition-colors">
              {icon}
            </div>
            <span className="text-xs font-mono-nums uppercase tracking-wider text-[var(--text-dimmed)]">
              {tag}
            </span>
          </div>
        </div>
        <h3 className="text-base font-medium text-[var(--text-primary)] mb-2">{title}</h3>
        <p className="text-sm text-[var(--text-secondary)] leading-relaxed flex-1">{description}</p>
        {widget && <div className="mt-4 pt-4 border-t border-[var(--border-subtle-new)]">{widget}</div>}
      </div>
    </div>
  );
}

function HealthGauge({ score = 0 }: { score?: number }) {
  const color = score >= 80 ? 'var(--success)' : score >= 50 ? 'var(--warning)' : 'var(--critical)';
  return (
    <div className="flex items-center gap-3">
      <div className="relative w-12 h-12">
        <svg className="w-full h-full transform -rotate-90" viewBox="0 0 36 36">
          <circle cx="18" cy="18" r="15" fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="3" />
          <circle
            cx="18"
            cy="18"
            r="15"
            fill="none"
            stroke={color}
            strokeWidth="3"
            strokeDasharray={`${(score / 100) * 94} 94`}
            strokeLinecap="round"
          />
        </svg>
        <span className="absolute inset-0 flex items-center justify-center text-xs font-mono-nums font-medium" style={{ color }}>
          {score}
        </span>
      </div>
      <div>
        <div className="text-xs text-[var(--text-tertiary)]">Health Score</div>
        <div className="text-sm font-medium" style={{ color }}>
          {score >= 80 ? 'Excellent' : score >= 50 ? 'Fair' : 'Poor'}
        </div>
      </div>
    </div>
  );
}

function MiniDonut({ data, total }: { data: { type: string; count: number; color: string }[]; total: number }) {
  const size = 48;
  const radius = size / 2 - 4;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  return (
    <div className="flex items-center gap-3">
      <svg width={size} height={size} className="transform -rotate-90">
        {data.map((item) => {
          const pct = total > 0 ? item.count / total : 0;
          const dash = pct * circumference;
          const current = offset;
          offset += dash;
          return (
            <circle
              key={item.type}
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="none"
              stroke={item.color}
              strokeWidth="6"
              strokeDasharray={`${dash} ${circumference - dash}`}
              strokeDashoffset={-current}
              strokeLinecap="round"
            />
          );
        })}
      </svg>
      <div>
        <div className="text-xs text-[var(--text-tertiary)]">Client Diversity</div>
        <div className="text-sm font-medium text-[var(--text-primary)]">{total} nodes</div>
      </div>
    </div>
  );
}

export default function BentoGrid({
  totalNodes = 0,
  healthyNodes = 0,
  healthScore = 0,
  totalPeers = 0,
  clientDistribution = [],
}: BentoGridProps) {
  const trend = [0, 0, 0, 0, 0, 0, 0].map((_, i) => Math.max(0, totalNodes - 3 + i));
  const clients = clientDistribution.length > 0
    ? clientDistribution
    : [
        { type: 'XDC', count: Math.round(totalNodes * 0.6), color: '#1E90FF' },
        { type: 'GP5', count: Math.round(totalNodes * 0.25), color: '#38bdf8' },
        { type: 'Erigon', count: Math.round(totalNodes * 0.1), color: '#f97316' },
        { type: 'Other', count: Math.round(totalNodes * 0.05), color: '#8b5cf6' },
      ];

  return (
    <section className="mb-6">
      <div className="mb-4">
        <span className="text-xs font-mono-nums uppercase tracking-wider text-[var(--text-dimmed)]">// capabilities</span>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-12 gap-4">
        <BentoCard
          tag="// monitoring"
          icon={<Activity className={ICON_CARD} />}
          title="Fleet Monitor"
          description="Real-time visibility into every node: sync status, peer health, resource utilization, and incident detection across the XDC network."
          colSpan={5}
          widget={
            <div className="flex items-center justify-between">
              <div>
                <div className="text-2xl font-medium font-mono-nums">{totalNodes}</div>
                <div className="text-xs text-[var(--text-tertiary)]">{healthyNodes} healthy</div>
              </div>
              <Sparkline data={trend} color="var(--accent-blue)" width={100} height={32} />
            </div>
          }
        />

        <BentoCard
          tag="// consensus"
          icon={<Boxes className={ICON_CARD} />}
          title="Multi-Client Support"
          description="GP5, Erigon, Nethermind, and Reth side-by-side. Track client diversity, version distribution, and CVE exposure from one dashboard."
          colSpan={7}
          widget={<MiniDonut data={clients} total={totalNodes} />}
        />

        <BentoCard
          tag="// p2p"
          icon={<Share2 className={ICON_CARD} />}
          title="Peer Mesh"
          description="Visualize global peer topology, geolocation diversity, and connection quality across the fleet."
          colSpan={4}
          widget={
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[var(--success)] animate-pulse" />
              <span className="text-sm font-medium">{totalPeers.toLocaleString()} connected peers</span>
            </div>
          }
        />

        <BentoCard
          tag="// ops"
          icon={<Zap className={ICON_CARD} />}
          title="Auto-Healing"
          description="Self-service restarts, force-sync, and automated runbook execution keep nodes in sync without manual intervention."
          colSpan={4}
        />

        <BentoCard
          tag="// scoring"
          icon={<HeartPulse className={ICON_CARD} />}
          title="Node Scoring"
          description="A composite health score grades every node on security, sync, peer quality, and uptime."
          colSpan={4}
          widget={<HealthGauge score={healthScore} />}
        />

        <BentoCard
          tag="// public"
          icon={<BarChart3 className={ICON_CARD} />}
          title="Public Telemetry"
          description="Open network stats, decentralization metrics, and validator leaderboards for the broader XDC community."
          colSpan={7}
          widget={
            <div className="grid grid-cols-3 gap-2 text-center">
              <div><div className="text-base font-medium font-mono-nums">{healthScore}%</div><div className="text-xs text-[var(--text-tertiary)]">Health</div></div>
              <div><div className="text-base font-medium font-mono-nums">{totalNodes}</div><div className="text-xs text-[var(--text-tertiary)]">Nodes</div></div>
              <div><div className="text-base font-medium font-mono-nums">{totalPeers}</div><div className="text-xs text-[var(--text-tertiary)]">Peers</div></div>
            </div>
          }
        />

        <BentoCard
          tag="// chatops"
          icon={<MessageSquare className={ICON_CARD} />}
          title="ChatOps"
          description="Telegram and webhook alerts put fleet status in your team channels, with actionable commands and runbook links."
          colSpan={5}
        />
      </div>
    </section>
  );
}

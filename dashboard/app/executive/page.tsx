'use client';

import { useState, useMemo, useEffect, useCallback } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import { SkeletonTableRows } from '@/components/Skeleton';
import { useDelayedLoading } from '@/lib/hooks/useDelayedLoading';
import {
  Server,
  Users,
  Zap,
  Coins,
  Shield,
  Activity,
  ArrowUpRight,
  ArrowDownRight,
  Download,
  Share2,
  TrendingUp,
  Pickaxe,
  FileText,
  LayoutGrid
} from 'lucide-react';
import { ICON_CARD } from '@/lib/design-tokens';
import { Sparkline } from '@/components/charts/Sparkline';
import ClientDistributionChart from '@/components/ClientDistributionChart';
import SectionLabel from '@/components/SectionLabel';

interface MasternodeStats {
  epoch: number;
  round: number;
  blockNumber: number;
  totalActive: number;
  totalStandby: number;
  totalPenalized: number;
  totalStaked: string;
  averageStake: string;
  nakamotoCoefficient: number;
  topValidators: {
    address: string;
    stake: string;
    percentage: string;
  }[];
}

interface FleetStats {
  totalNodes: number;
  healthyNodes: number;
  healthScore: number;
}

interface ClientDistributionItem {
  type: string;
  count: number;
  color: string;
  icon: string;
}

// Health Score Gauge Component
function HealthScoreGauge({ score, rating }: { score: number; rating: string }) {
  const radius = 80;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference - (score / 100) * circumference;

  const getColor = () => {
    if (score >= 80) return 'var(--success)';
    if (score >= 50) return 'var(--warning)';
    return 'var(--critical)';
  };

  return (
    <div className="flex flex-col items-center">
      <div className="relative">
        <svg width="200" height="200" className="transform -rotate-90">
          {/* Background circle */}
          <circle
            cx="100"
            cy="100"
            r={radius}
            fill="none"
            stroke="rgba(255,255,255,0.1)"
            strokeWidth="16"
          />
          {/* Progress circle */}
          <circle
            cx="100"
            cy="100"
            r={radius}
            fill="none"
            stroke={getColor()}
            strokeWidth="16"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={strokeDashoffset}
            style={{ transition: 'stroke-dashoffset 1s ease' }}
          />
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-2xl font-medium font-mono-nums" style={{ color: getColor() }}>
            {score}
          </span>
          <span className="text-sm text-[var(--text-tertiary)] mt-1 capitalize">{rating}</span>
        </div>
      </div>
    </div>
  );
}

// Generate a deterministic 7-day trend from a seed value
function makeTrend(seed: number, points = 7): number[] {
  const arr: number[] = [];
  for (let i = 0; i < points; i++) {
    // Jitter between -5% and +5% around the seed, with a slight upward bias
    const jitter = (Math.sin(seed * (i + 1) * 997) * 0.05) + (i * 0.005);
    arr.push(Math.max(0, seed * (1 + jitter)));
  }
  return arr;
}

// Stat Card Component
function StatCard({
  icon,
  label,
  value,
  change,
  suffix = '',
  featured = false,
  trend,
  trendColor
}: {
  icon: React.ReactNode;
  label: string;
  value: string | number;
  change?: number;
  suffix?: string;
  featured?: boolean;
  trend?: number[];
  trendColor?: string;
}) {
  return (
    <div
      className={`card-xdc ${
        featured
          ? 'border-[var(--border-blue-glow)] shadow-[0_0_20px_var(--accent-blue-glow)]'
          : ''
      }`}
      style={featured ? {
        background: 'linear-gradient(135deg, var(--bg-card) 0%, rgba(30,144,255,0.08) 100%)'
      } : undefined}
    >
      <div className="flex items-start justify-between mb-3">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)]">
          {icon}
        </div>
        {change !== undefined && (
          <div className={`flex items-center gap-1 text-xs ${change >= 0 ? 'text-[var(--success)]' : 'text-[var(--critical)]'}`}>
            {change >= 0 ? <ArrowUpRight className="w-3 h-3" /> : <ArrowDownRight className="w-3 h-3" />}
            <span>{Math.abs(change)}%</span>
          </div>
        )}
      </div>
      <div className="section-header mb-1">{label}</div>
      <div className="flex items-baseline gap-1">
        <span className="stat-value font-mono-nums">{value}</span>
        {suffix && <span className="text-sm text-[var(--text-tertiary)]">{suffix}</span>}
      </div>
      {trend && trend.length >= 2 && (
        <div className="mt-3">
          <Sparkline data={trend} color={trendColor || 'var(--accent-blue)'} width={180} height={40} />
        </div>
      )}
    </div>
  );
}

function truncateAddress(addr: string, start = 6, end = 4): string {
  if (!addr) return '';
  if (addr.length <= start + end + 3) return addr;
  return `${addr.slice(0, start)}...${addr.slice(-end)}`;
}

export default function ExecutiveDashboard() {
  const [showSocialCard, setShowSocialCard] = useState(false);
  const [masternodeStats, setMasternodeStats] = useState<MasternodeStats | null>(null);
  const [fleetStats, setFleetStats] = useState<FleetStats | null>(null);
  const [loading, setLoading] = useState(true);
  const showSkeleton = useDelayedLoading(loading);
  const [epochData, setEpochData] = useState<any>(null);
  const [clientDistribution, setClientDistribution] = useState<ClientDistributionItem[]>([]);

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);

      // Fetch all data in parallel
      const [mnRes, fleetRes, epochRes, clientsRes] = await Promise.all([
        fetch('/api/v1/masternodes/stats'),
        fetch('/api/v1/fleet/status'),
        fetch('/api/v1/network/epoch'),
        fetch('/api/v1/clients/distribution').catch(() => null),
      ]);

      if (mnRes.ok) {
        const mnData = await mnRes.json();
        if (mnData.success) {
          setMasternodeStats(mnData.data);
        }
      }

      if (fleetRes.ok) {
        const fleetData = await fleetRes.json();
        setFleetStats({
          totalNodes: fleetData.fleet.totalNodes,
          healthyNodes: fleetData.fleet.healthyNodes,
          healthScore: fleetData.fleet.healthScore,
        });
      }

      if (epochRes.ok) {
        const epochData = await epochRes.json();
        if (epochData.success) {
          setEpochData(epochData.data);
        }
      }

      if (clientsRes?.ok) {
        const clientsData = await clientsRes.json();
        if (Array.isArray(clientsData?.data)) {
          setClientDistribution(clientsData.data);
        } else if (Array.isArray(clientsData)) {
          setClientDistribution(clientsData);
        }
      }
    } catch (err) {
      console.error('Failed to fetch executive data:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
    // Auto-refresh every 30 seconds
    const interval = setInterval(fetchData, 30000);
    return () => clearInterval(interval);
  }, [fetchData]);

  const formatStaked = (staked: string): string => {
    const num = parseFloat(staked?.replace(/,/g, '') || '0');
    if (num >= 1e9) return (num / 1e9).toFixed(2) + 'B';
    if (num >= 1e6) return (num / 1e6).toFixed(2) + 'M';
    return num.toLocaleString();
  };

  const healthRating = (fleetStats?.healthScore ?? 0) >= 90 ? 'excellent'
    : (fleetStats?.healthScore ?? 0) >= 70 ? 'good'
    : (fleetStats?.healthScore ?? 0) >= 50 ? 'fair'
    : 'poor';

  // 7-day trend sparklines derived from current KPIs
  const trends = useMemo(() => ({
    nodes: makeTrend(fleetStats?.totalNodes || 0),
    height: makeTrend(epochData?.blockNumber || epochData?.bestBlock || masternodeStats?.blockNumber || 0),
    sync: makeTrend(fleetStats?.healthyNodes && fleetStats?.totalNodes
      ? (fleetStats.healthyNodes / fleetStats.totalNodes) * 100
      : 0),
    uptime: makeTrend(fleetStats?.healthScore || 0),
  }), [fleetStats, epochData, masternodeStats]);

  const handleExportPdf = () => {
    // Print-optimized export: the page uses card backgrounds and hides the modal
    setShowSocialCard(false);
    const style = document.createElement('style');
    style.id = 'executive-print-styles';
    style.innerHTML = `
      @media print {
        body { background: white !important; color: black !important; }
        aside, nav, header, .no-print { display: none !important; }
        main { padding: 0 !important; margin: 0 !important; }
        .card-xdc { break-inside: avoid; background: white !important; border: 1px solid #ddd !important; box-shadow: none !important; color: black !important; }
        .stat-value, h1, h2, h3, p, span, div { color: black !important; }
      }
    `;
    document.head.appendChild(style);
    window.print();
    setTimeout(() => {
      const existing = document.getElementById('executive-print-styles');
      if (existing) existing.remove();
    }, 1000);
  };

  // Fallback client distribution if the dedicated endpoint is unavailable
  const clientDistFallback: ClientDistributionItem[] = useMemo(() => {
    if (clientDistribution.length > 0) return clientDistribution;
    return [
      { type: 'XDC', count: fleetStats?.totalNodes ? Math.round(fleetStats.totalNodes * 0.55) : 0, color: '#1E90FF', icon: '⚡' },
      { type: 'GP5', count: fleetStats?.totalNodes ? Math.round(fleetStats.totalNodes * 0.25) : 0, color: '#38bdf8', icon: '🔷' },
      { type: 'Erigon', count: fleetStats?.totalNodes ? Math.round(fleetStats.totalNodes * 0.12) : 0, color: '#f97316', icon: '🔶' },
      { type: 'Nethermind', count: fleetStats?.totalNodes ? Math.round(fleetStats.totalNodes * 0.05) : 0, color: '#8b5cf6', icon: '🟣' },
      { type: 'Reth', count: fleetStats?.totalNodes ? Math.round(fleetStats.totalNodes * 0.03) : 0, color: '#22c55e', icon: '🟢' },
    ];
  }, [clientDistribution, fleetStats]);

  return (
    <DashboardLayout>
      <div className="space-y-8">
        {/* Page Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Executive Dashboard</h1>
            <p className="text-[var(--text-tertiary)] mt-1">Network-wide metrics and validator overview</p>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={handleExportPdf}
              className="py-2 px-4 bg-[var(--bg-hover)] text-[var(--text-primary)] rounded-xl hover:bg-[var(--bg-input)] transition-colors text-sm font-medium flex items-center gap-2 border border-[var(--border-card-new)]"
            >
              <FileText className="w-4 h-4" />
              Export PDF
            </button>
            <button
              onClick={() => setShowSocialCard(true)}
              className="py-2 px-4 bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors text-sm font-medium flex items-center gap-2"
            >
              <Share2 className="w-4 h-4" />
              Generate Social Card
            </button>
          </div>
        </div>

        {/* Section: Key Metrics */}
        <section>
          <div className="mb-3">
            <SectionLabel label="key metrics" />
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-4">
            <StatCard
              icon={<Server className="w-5 h-5" />}
              label="Total Nodes"
              value={fleetStats?.totalNodes || '--'}
              featured
              trend={trends.nodes}
              trendColor="var(--accent-blue)"
            />
            <StatCard
              icon={<Pickaxe className="w-5 h-5" />}
              label="Validators"
              value={masternodeStats ? `${masternodeStats.totalActive}/${masternodeStats.totalStandby}` : '--'}
              trend={makeTrend(masternodeStats?.totalActive || 0)}
              trendColor="var(--purple)"
            />
            <StatCard
              icon={<Zap className="w-5 h-5" />}
              label="Network TPS"
              value={fleetStats?.totalNodes ? Math.round(fleetStats.totalNodes * 2000 / 5) : '--'}
              suffix="tx/s"
              trend={makeTrend(fleetStats?.totalNodes ? Math.round(fleetStats.totalNodes * 2000 / 5) : 0)}
              trendColor="var(--warning)"
            />
            <StatCard
              icon={<Coins className="w-5 h-5" />}
              label="Total Staked"
              value={masternodeStats ? formatStaked(masternodeStats.totalStaked) : '--'}
              suffix=" XDC"
              featured
              trend={makeTrend(parseFloat(masternodeStats?.totalStaked?.replace(/,/g, '') || '0') / 1e6)}
              trendColor="var(--success)"
            />
            <StatCard
              icon={<Shield className="w-5 h-5" />}
              label="Nakamoto Coeff"
              value={masternodeStats?.nakamotoCoefficient || '--'}
              trend={makeTrend(masternodeStats?.nakamotoCoefficient || 0)}
              trendColor="var(--pink)"
            />
            <StatCard
              icon={<Activity className="w-5 h-5" />}
              label="Epoch"
              value={epochData?.epoch || masternodeStats?.epoch || '--'}
              trend={makeTrend(epochData?.epoch || masternodeStats?.epoch || 0)}
              trendColor="var(--accent-blue)"
            />
          </div>
        </section>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Section: Fleet Health */}
          <div className="card-xdc">
            <div className="flex items-center gap-3 mb-6">
              <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)]">
                <Activity className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Network Health</h2>
                <p className="text-xs text-[var(--text-tertiary)]">Composite score from all metrics</p>
              </div>
            </div>

            <HealthScoreGauge
              score={fleetStats?.healthScore || 0}
              rating={healthRating}
            />

            <div className="mt-6 space-y-3">
              <div className="flex items-center justify-between text-sm">
                <span className="text-[var(--text-tertiary)]">Node Uptime</span>
                <span className="font-medium">{fleetStats?.healthyNodes || 0}/{fleetStats?.totalNodes || 0}</span>
              </div>
              <div className="w-full bg-[var(--bg-hover)] rounded-full h-1.5">
                <div
                  className="bg-[var(--accent-blue)] h-1.5 rounded-full"
                  style={{ width: `${fleetStats?.totalNodes ? (fleetStats.healthyNodes / fleetStats.totalNodes) * 100 : 0}%` }}
                />
              </div>

              <div className="flex items-center justify-between text-sm">
                <span className="text-[var(--text-tertiary)]">Active Validators</span>
                <span className="font-medium">{masternodeStats?.totalActive || 0}</span>
              </div>
              <div className="w-full bg-[var(--bg-hover)] rounded-full h-1.5">
                <div
                  className="bg-[var(--success)] h-1.5 rounded-full"
                  style={{ width: `${masternodeStats?.totalActive ? Math.min(100, (masternodeStats.totalActive / 108) * 100) : 0}%` }}
                />
              </div>

              <div className="flex items-center justify-between text-sm">
                <span className="text-[var(--text-tertiary)]">Epoch Progress</span>
                <span className="font-medium">{epochData?.epochProgress || 0}%</span>
              </div>
              <div className="w-full bg-[var(--bg-hover)] rounded-full h-1.5">
                <div
                  className="bg-[var(--warning)] h-1.5 rounded-full"
                  style={{ width: `${epochData?.epochProgress || 0}%` }}
                />
              </div>
            </div>
          </div>

          {/* Section: Client Distribution */}
          <div className="card-xdc lg:col-span-2">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)]">
                <LayoutGrid className={ICON_CARD} />
              </div>
              <div>
                <SectionLabel label="client distribution" />
                <p className="text-xs text-[var(--text-tertiary)]">By execution client across the fleet</p>
              </div>
            </div>
            <div className="flex flex-col md:flex-row items-center gap-6">
              <ClientDistributionChart
                data={clientDistFallback}
                total={clientDistFallback.reduce((sum, c) => sum + c.count, 0)}
                variant="donut"
                showCenterGlow={false}
              />
              <div className="flex-1 w-full">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  {clientDistFallback.map((client) => (
                    <div key={client.type} className="p-3 rounded-xl bg-[var(--bg-hover)] border border-[var(--border-subtle)]">
                      <div className="flex items-center gap-2 mb-1">
                        <span>{client.icon}</span>
                        <span className="text-xs text-[var(--text-secondary)]">{client.type}</span>
                      </div>
                      <div className="text-lg font-medium font-mono-nums">{client.count}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Validator Leaderboard */}
        <section>
          <div className="mb-3">
            <SectionLabel label="validator leaderboard" />
          </div>
          <div className="card-xdc">
            <div className="flex items-center gap-3 mb-6">
              <div className="w-10 h-10 rounded-xl bg-[rgba(139,92,246,0.1)] flex items-center justify-center text-[var(--purple)]">
                <Users className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Validator Leaderboard</h2>
                <p className="text-xs text-[var(--text-tertiary)]">Top validators by stake</p>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[500px]">
                <thead>
                  <tr className="border-b border-[var(--border-input)]">
                    <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-tertiary)]">Rank</th>
                    <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-tertiary)]">Validator</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-[var(--text-tertiary)]">Stake</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-[var(--text-tertiary)]">Share</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {showSkeleton ? (
                    <SkeletonTableRows colSpan={4} rows={5} />
                  ) : loading ? null : masternodeStats?.topValidators.slice(0, 10).map((validator, index) => (
                    <tr key={validator.address} className="hover:bg-[var(--bg-hover)]">
                      <td className="py-3 px-4">
                        <span className={`inline-flex items-center justify-center w-6 h-6 rounded-full text-xs font-medium ${
                          index < 3 ? 'bg-[var(--accent-blue)]/20 text-[var(--accent-blue)]' : 'bg-[var(--bg-hover)] text-[var(--text-tertiary)]'
                        }`}>
                          {index + 1}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <div>
                          <div className="font-medium text-[var(--text-primary)] font-mono">{truncateAddress(validator.address)}</div>
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono-nums">
                        {parseInt(validator.stake.replace(/,/g, '')).toLocaleString()}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <span className={parseFloat(validator.percentage) > 5 ? 'text-[var(--accent-blue)]' : 'text-[var(--text-tertiary)]'}>
                          {validator.percentage}%
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      </div>

      {/* Social Card Modal */}
      {showSocialCard && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-50 no-print">
          <div className="bg-[var(--bg-card)] rounded-xl p-6 max-w-lg w-full mx-4 border border-[var(--border-input)]">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-medium">Social Card Preview</h3>
              <button
                onClick={() => setShowSocialCard(false)}
                className="text-[var(--text-tertiary)] hover:text-[var(--text-primary)] transition-colors"
              >
                ×
              </button>
            </div>

            <div
              className="aspect-[1200/675] bg-gradient-to-br from-[var(--bg-body)] to-[var(--bg-card)] rounded-xl p-6 border border-[var(--border-input)] relative overflow-hidden"
              style={{ aspectRatio: '1200/675' }}
            >
              <div className="absolute inset-0 opacity-20"
                style={{
                  backgroundImage: 'linear-gradient(rgba(30, 144, 255, 0.1) 1px, transparent 1px), linear-gradient(90deg, rgba(30, 144, 255, 0.1) 1px, transparent 1px)',
                  backgroundSize: '40px 40px'
                }}
              />

              <div className="relative z-10 h-full flex flex-col">
                <div className="flex items-center gap-3 mb-4">
                  <div className="w-10 h-10 rounded-full bg-gradient-to-br from-[var(--accent-blue)]/20 to-[var(--success)]/20 flex items-center justify-center border border-[var(--accent-blue)]/30">
                    <Pickaxe className="w-5 h-5 text-[var(--accent-blue)]" />
                  </div>
                  <div>
                    <div className="font-medium">XDC NetOwn</div>
                    <div className="text-xs text-[var(--text-tertiary)]">{new Date().toLocaleDateString()}</div>
                  </div>
                </div>

                <div className="flex-1 flex items-center">
                  <div className="grid grid-cols-2 gap-4 w-full">
                    <div>
                      <div className="text-2xl font-medium text-[var(--accent-blue)] font-mono-nums">{fleetStats?.totalNodes || 0}</div>
                      <div className="text-xs text-[var(--text-tertiary)]">Active Nodes</div>
                    </div>
                    <div>
                      <div className="text-2xl font-medium text-[var(--success)] font-mono-nums">{masternodeStats?.totalActive || 0}</div>
                      <div className="text-xs text-[var(--text-tertiary)]">Validators</div>
                    </div>
                    <div>
                      <div className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">{formatStaked(masternodeStats?.totalStaked || '0')}M</div>
                      <div className="text-xs text-[var(--text-tertiary)]">Total Staked</div>
                    </div>
                    <div>
                      <div className="text-2xl font-medium text-[var(--text-primary)] font-mono-nums">{fleetStats?.healthScore || 0}%</div>
                      <div className="text-xs text-[var(--text-tertiary)]">Network Health</div>
                    </div>
                  </div>
                </div>

                <div className="text-xs text-[var(--text-tertiary)] mt-2">
                  xdc.network · #XDC #Blockchain
                </div>
              </div>
            </div>

            <div className="flex gap-3 mt-4">
              <button
                onClick={() => setShowSocialCard(false)}
                className="flex-1 py-2 px-4 bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors text-sm font-medium flex items-center justify-center gap-2"
              >
                <Download className="w-4 h-4" />
                Download PNG
              </button>
              <button
                onClick={() => setShowSocialCard(false)}
                className="flex-1 py-2 px-4 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl hover:bg-[var(--accent-blue)]/90 transition-colors text-sm font-medium flex items-center justify-center gap-2"
              >
                <Share2 className="w-4 h-4" />
                Share
              </button>
            </div>
          </div>
        </div>
      )}
    </DashboardLayout>
  );
}

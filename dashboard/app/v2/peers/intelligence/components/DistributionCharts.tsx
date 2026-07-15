'use client';

import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import { PeerIntelligenceNode } from '@/lib/types/peer-intelligence';

interface DistributionChartsProps {
  nodes: PeerIntelligenceNode[];
}

const CLIENT_COLORS = {
  geth: '#0A84FF',
  erigon: '#FF9F0A',
  nethermind: '#BF5AF2',
  reth: '#30D158',
  xdc: '#0AD4FF',
  unknown: '#94A3B8',
} as const;

const STATUS_COLORS = {
  low: '#22C55E',
  medium: '#F59E0B',
  high: '#EF4444',
} as const;

function getClientColor(client: string): string {
  return (CLIENT_COLORS as Record<string, string>)[client] || CLIENT_COLORS.unknown;
}

function countBy(nodes: PeerIntelligenceNode[], key: keyof PeerIntelligenceNode): Record<string, number> {
  const counts: Record<string, number> = {};
  nodes.forEach((n) => {
    const value = String(n[key] || 'unknown').toLowerCase();
    counts[value] = (counts[value] || 0) + 1;
  });
  return counts;
}

export function DistributionCharts({ nodes }: DistributionChartsProps) {
  const clientRef = useRef<HTMLDivElement>(null);
  const networkRef = useRef<HTMLDivElement>(null);
  const riskRef = useRef<HTMLDivElement>(null);
  const roleRef = useRef<HTMLDivElement>(null);
  const chartsRef = useRef<echarts.ECharts[]>([]);

  const fleetNodes = nodes.filter((n) => n.isFleet);

  useEffect(() => {
    if (!clientRef.current || !networkRef.current || !riskRef.current || !roleRef.current) return;

    chartsRef.current.forEach((c) => c.dispose());
    chartsRef.current = [];

    const theme = 'dark';
    const common = {
      backgroundColor: 'transparent',
      textStyle: { color: '#94A3B8', fontSize: 11 },
      tooltip: {
        backgroundColor: 'rgba(6, 8, 12, 0.95)',
        borderColor: 'rgba(255,255,255,0.08)',
        textStyle: { color: '#F8FAFC' },
      },
    };

    const clientCounts = countBy(fleetNodes, 'clientType');
    const clientChart = echarts.init(clientRef.current, theme, { renderer: 'canvas' });
    clientChart.setOption({
      ...common,
      title: { text: 'Client Type', left: 'center', textStyle: { color: '#F8FAFC', fontSize: 13 } },
      series: [{
        type: 'pie',
        radius: ['40%', '70%'],
        data: Object.entries(clientCounts).map(([name, value]) => ({
          name,
          value,
          itemStyle: { color: getClientColor(name) },
        })),
        label: { color: '#F8FAFC', formatter: '{b}: {c}' },
      }],
    });
    chartsRef.current.push(clientChart);

    const roleCounts = countBy(fleetNodes, 'role');
    const roleChart = echarts.init(roleRef.current, theme, { renderer: 'canvas' });
    roleChart.setOption({
      ...common,
      title: { text: 'Node Role', left: 'center', textStyle: { color: '#F8FAFC', fontSize: 13 } },
      series: [{
        type: 'pie',
        radius: ['40%', '70%'],
        data: Object.entries(roleCounts).map(([name, value]) => ({
          name,
          value,
          itemStyle: { color: getClientColor(name) },
        })),
        label: { color: '#F8FAFC', formatter: '{b}: {c}' },
      }],
    });
    chartsRef.current.push(roleChart);

    const riskCounts = countBy(fleetNodes, 'isolationRisk');
    const riskChart = echarts.init(riskRef.current, theme, { renderer: 'canvas' });
    riskChart.setOption({
      ...common,
      title: { text: 'Isolation Risk', left: 'center', textStyle: { color: '#F8FAFC', fontSize: 13 } },
      xAxis: { type: 'category' as const, data: Object.keys(riskCounts), axisLabel: { color: '#94A3B8' } },
      yAxis: { type: 'value' as const, axisLabel: { color: '#94A3B8' }, splitLine: { lineStyle: { color: 'rgba(255,255,255,0.05)' } } },
      series: [{
        type: 'bar',
        data: Object.entries(riskCounts).map(([name, value]) => ({
          name,
          value,
          itemStyle: { color: (STATUS_COLORS as Record<string, string>)[name] || '#94A3B8' },
        })),
        barWidth: '40%',
      }],
    });
    chartsRef.current.push(riskChart);

    const networkChart = echarts.init(networkRef.current, theme, { renderer: 'canvas' });
    networkChart.setOption({
      ...common,
      title: { text: 'Peer Count Distribution', left: 'center', textStyle: { color: '#F8FAFC', fontSize: 13 } },
      xAxis: { type: 'category' as const, data: fleetNodes.map((n) => n.name), axisLabel: { show: false } },
      yAxis: { type: 'value' as const, axisLabel: { color: '#94A3B8' }, splitLine: { lineStyle: { color: 'rgba(255,255,255,0.05)' } } },
      series: [{
        type: 'bar',
        data: fleetNodes.map((n) => ({
          name: n.name,
          value: n.peerCount,
          itemStyle: { color: getClientColor(n.clientType) },
        })),
        barWidth: '40%',
      }],
    });
    chartsRef.current.push(networkChart);

    const handleResize = () => chartsRef.current.forEach((c) => c.resize());
    window.addEventListener('resize', handleResize);

    return () => {
      window.removeEventListener('resize', handleResize);
      chartsRef.current.forEach((c) => c.dispose());
      chartsRef.current = [];
    };
  }, [fleetNodes]);

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
      <div ref={clientRef} className="h-[200px] rounded-xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]" />
      <div ref={networkRef} className="h-[200px] rounded-xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]" />
      <div ref={riskRef} className="h-[200px] rounded-xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]" />
      <div ref={roleRef} className="h-[200px] rounded-xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]" />
    </div>
  );
}

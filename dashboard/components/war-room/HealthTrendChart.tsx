'use client';

import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { WarRoomHealth } from '@/services/consensus-war-room';

interface HealthTrendChartProps {
  health: WarRoomHealth;
}

export default function HealthTrendChart({ health }: HealthTrendChartProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current || health.history.length === 0) return;

    const chart = echarts.init(ref.current, 'dark', { renderer: 'canvas' });

    chart.setOption({
      backgroundColor: 'transparent',
      grid: { left: 36, right: 16, top: 16, bottom: 26 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: 'rgba(6, 8, 12, 0.95)',
        borderColor: 'rgba(255,255,255,0.08)',
        textStyle: { color: '#F8FAFC', fontSize: 12 },
      },
      xAxis: {
        type: 'category',
        data: health.history.map((h) => h.timestamp.slice(11, 16)),
        axisLine: { lineStyle: { color: 'rgba(255,255,255,0.12)' } },
        axisLabel: { color: '#64748B', fontSize: 10 },
      },
      yAxis: {
        type: 'value',
        max: 100,
        min: 0,
        splitLine: { lineStyle: { color: 'rgba(255,255,255,0.06)' } },
        axisLabel: { color: '#64748B', fontSize: 10 },
      },
      series: [
        {
          name: 'Consensus health',
          type: 'line',
          smooth: true,
          data: health.history.map((h) => h.score),
          lineStyle: { color: '#0A84FF', width: 2 },
          itemStyle: { color: '#0A84FF' },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [
                { offset: 0, color: 'rgba(10,132,255,0.25)' },
                { offset: 1, color: 'rgba(10,132,255,0.02)' },
              ],
            },
          },
          markLine: {
            silent: true,
            symbol: 'none',
            lineStyle: { color: 'rgba(245,158,11,0.5)', type: 'dashed' },
            data: [{ yAxis: 80, label: { color: '#f59e0b', fontSize: 10, formatter: 'healthy ≥80' } }],
          },
        },
      ],
    });

    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      chart.dispose();
    };
  }, [health]);

  if (health.history.length === 0) {
    return (
      <p className="text-sm text-[var(--text-secondary)] p-4">
        No consensus health history recorded yet. The trend appears once
        <code> consensus_health</code> snapshots accumulate.
      </p>
    );
  }

  return <div ref={ref} className="w-full h-56" />;
}

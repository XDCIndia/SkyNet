'use client';

import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { DecentralizationTrendPoint } from '@/lib/decentralization-db';

interface DecentralizationTrendChartProps {
  history: DecentralizationTrendPoint[];
}

const AXIS_STYLE = {
  axisLine: { lineStyle: { color: 'rgba(255,255,255,0.1)' } },
  axisLabel: { color: 'var(--text-tertiary)', fontSize: 11 },
  splitLine: { lineStyle: { color: 'rgba(255,255,255,0.05)' } },
};

/**
 * Historical trend for the Network Decentralization Index (issue #434):
 * Nakamoto coefficient (left axis, count) against censorship-resistance
 * score, stake Gini (×100) and geo HHI (×100) on the right axis.
 */
export default function DecentralizationTrendChart({ history }: DecentralizationTrendChartProps) {
  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstanceRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    if (!chartRef.current || history.length === 0) return;

    if (chartInstanceRef.current) {
      chartInstanceRef.current.dispose();
    }
    const chart = echarts.init(chartRef.current, 'dark', { renderer: 'canvas' });
    chartInstanceRef.current = chart;

    const days = history.map(h => h.day);

    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis' as const,
        backgroundColor: 'rgba(17, 24, 39, 0.95)',
        borderColor: 'rgba(255, 255, 255, 0.06)',
        textStyle: { color: 'var(--text-primary)' },
      },
      legend: {
        textStyle: { color: 'var(--text-secondary)', fontSize: 11 },
        top: 0,
      },
      grid: { left: 40, right: 44, top: 36, bottom: 28 },
      xAxis: { type: 'category' as const, data: days, ...AXIS_STYLE },
      yAxis: [
        {
          type: 'value' as const,
          name: 'Nakamoto',
          nameTextStyle: { color: 'var(--text-tertiary)', fontSize: 10 },
          minInterval: 1,
          ...AXIS_STYLE,
        },
        {
          type: 'value' as const,
          name: 'Score',
          nameTextStyle: { color: 'var(--text-tertiary)', fontSize: 10 },
          min: 0,
          max: 100,
          ...AXIS_STYLE,
          splitLine: { show: false },
        },
      ],
      series: [
        {
          name: 'Nakamoto coefficient',
          type: 'line' as const,
          yAxisIndex: 0,
          data: history.map(h => h.nakamotoCoefficient),
          smooth: true,
          symbolSize: 5,
          lineStyle: { width: 2 },
          itemStyle: { color: 'var(--accent-blue)' },
        },
        {
          name: 'Censorship resistance',
          type: 'line' as const,
          yAxisIndex: 1,
          data: history.map(h => h.censorshipScore),
          smooth: true,
          symbolSize: 5,
          lineStyle: { width: 2 },
          itemStyle: { color: 'var(--success)' },
        },
        {
          name: 'Stake Gini ×100',
          type: 'line' as const,
          yAxisIndex: 1,
          data: history.map(h => (h.stakeGini != null ? Math.round(h.stakeGini * 1000) / 10 : null)),
          smooth: true,
          symbolSize: 4,
          lineStyle: { width: 1.5, type: 'dashed' as const },
          itemStyle: { color: 'var(--warning)' },
        },
        {
          name: 'Geo HHI ×100',
          type: 'line' as const,
          yAxisIndex: 1,
          data: history.map(h => (h.geoHhi != null ? Math.round(h.geoHhi * 1000) / 10 : null)),
          smooth: true,
          symbolSize: 4,
          lineStyle: { width: 1.5, type: 'dashed' as const },
          itemStyle: { color: 'var(--purple)' },
        },
      ],
    });

    const handleResize = () => chart.resize();
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      chart.dispose();
    };
  }, [history]);

  return <div ref={chartRef} className="w-full h-[320px]" />;
}

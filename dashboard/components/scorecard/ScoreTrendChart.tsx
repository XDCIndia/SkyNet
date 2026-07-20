'use client';

import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { ScorecardHistoryPoint } from '@/services/validator-score';

interface ScoreTrendChartProps {
  points: ScorecardHistoryPoint[];
}

export default function ScoreTrendChart({ points }: ScoreTrendChartProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current || points.length === 0) return;

    const chart = echarts.init(ref.current, 'dark', { renderer: 'canvas' });

    chart.setOption({
      backgroundColor: 'transparent',
      grid: { left: 40, right: 16, top: 24, bottom: 28 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: 'rgba(6, 8, 12, 0.95)',
        borderColor: 'rgba(255,255,255,0.08)',
        textStyle: { color: '#F8FAFC', fontSize: 12 },
      },
      legend: {
        data: ['Overall score', 'Uptime %', 'Vote %', 'QC %'],
        textStyle: { color: '#94A3B8', fontSize: 11 },
        top: 0,
      },
      xAxis: {
        type: 'category',
        data: points.map((p) => p.date.slice(5)),
        axisLine: { lineStyle: { color: 'rgba(255,255,255,0.12)' } },
        axisLabel: { color: '#64748B', fontSize: 10 },
      },
      yAxis: {
        type: 'value',
        max: 100,
        splitLine: { lineStyle: { color: 'rgba(255,255,255,0.06)' } },
        axisLabel: { color: '#64748B', fontSize: 10 },
      },
      series: [
        {
          name: 'Overall score',
          type: 'line',
          smooth: true,
          data: points.map((p) => p.overallScore),
          lineStyle: { color: '#0A84FF', width: 2 },
          itemStyle: { color: '#0A84FF' },
          areaStyle: { color: 'rgba(10,132,255,0.12)' },
          connectNulls: true,
        },
        {
          name: 'Uptime %',
          type: 'line',
          smooth: true,
          data: points.map((p) => p.uptimePercent),
          lineStyle: { color: '#10b981', width: 1.5 },
          itemStyle: { color: '#10b981' },
          connectNulls: true,
        },
        {
          name: 'Vote %',
          type: 'line',
          smooth: true,
          data: points.map((p) => p.voteParticipationPercent),
          lineStyle: { color: '#f59e0b', width: 1.5 },
          itemStyle: { color: '#f59e0b' },
          connectNulls: true,
        },
        {
          name: 'QC %',
          type: 'line',
          smooth: true,
          data: points.map((p) => p.qcContributionPercent),
          lineStyle: { color: '#BF5AF2', width: 1.5 },
          itemStyle: { color: '#BF5AF2' },
          connectNulls: true,
        },
      ],
    });

    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      chart.dispose();
    };
  }, [points]);

  if (points.length === 0) {
    return (
      <p className="text-sm text-[var(--text-secondary)] p-4">
        No historical performance data recorded yet.
      </p>
    );
  }

  return <div ref={ref} className="w-full h-72" />;
}

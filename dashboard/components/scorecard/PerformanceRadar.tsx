'use client';

import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';

interface PerformanceRadarProps {
  uptime: number;
  blockProduction: number;
  voteParticipation: number;
  qcContribution: number;
}

export default function PerformanceRadar({
  uptime,
  blockProduction,
  voteParticipation,
  qcContribution,
}: PerformanceRadarProps) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    if (!ref.current) return;

    chartRef.current?.dispose();
    const chart = echarts.init(ref.current, 'dark', { renderer: 'canvas' });
    chartRef.current = chart;

    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: {
        backgroundColor: 'rgba(6, 8, 12, 0.95)',
        borderColor: 'rgba(255,255,255,0.08)',
        textStyle: { color: '#F8FAFC' },
      },
      radar: {
        indicator: [
          { name: 'Uptime', max: 100 },
          { name: 'Block Production', max: 100 },
          { name: 'Vote Participation', max: 100 },
          { name: 'QC Contribution', max: 100 },
        ],
        radius: '65%',
        axisName: { color: '#94A3B8', fontSize: 11 },
        splitArea: { areaStyle: { color: ['rgba(255,255,255,0.02)', 'rgba(255,255,255,0.04)'] } },
        splitLine: { lineStyle: { color: 'rgba(255,255,255,0.08)' } },
        axisLine: { lineStyle: { color: 'rgba(255,255,255,0.12)' } },
      },
      series: [
        {
          type: 'radar',
          data: [
            {
              value: [uptime, blockProduction, voteParticipation, qcContribution],
              name: 'Performance',
              areaStyle: { color: 'rgba(10, 132, 255, 0.25)' },
              lineStyle: { color: '#0A84FF', width: 2 },
              itemStyle: { color: '#0A84FF' },
            },
          ],
        },
      ],
    });

    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      chart.dispose();
    };
  }, [uptime, blockProduction, voteParticipation, qcContribution]);

  return <div ref={ref} className="w-full h-64" />;
}

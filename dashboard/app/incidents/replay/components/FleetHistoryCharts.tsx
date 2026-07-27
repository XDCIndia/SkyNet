'use client';

import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import { FleetHistoryBucket } from '@/lib/types/fleet-history';

interface FleetHistoryChartsProps {
  buckets: FleetHistoryBucket[];
  currentTime: Date;
  startTime: Date;
  endTime: Date;
}

function formatTimeLabel(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function FleetHistoryCharts({
  buckets,
  currentTime,
}: FleetHistoryChartsProps) {
  const healthRef = useRef<HTMLDivElement>(null);
  const nodesRef = useRef<HTMLDivElement>(null);
  const eventsRef = useRef<HTMLDivElement>(null);
  const chartsRef = useRef<echarts.ECharts[]>([]);

  useEffect(() => {
    if (!healthRef.current || !nodesRef.current || !eventsRef.current) return;

    chartsRef.current.forEach((c) => c.dispose());
    chartsRef.current = [];

    const timestamps = buckets.map((b) => b.timestamp);
    const labels = timestamps.map(formatTimeLabel);

    const commonGrid = { left: 42, right: 10, top: 38, bottom: 18 };
    const playheadMarkLine = {
      silent: true,
      symbol: ['none', 'none'],
      lineStyle: { color: '#ffffff', width: 2, type: 'dashed' },
      data: [{ xAxis: currentTime.toISOString(), label: { show: false } }],
    };

    const commonOption = {
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        backgroundColor: 'rgba(15,23,42,0.95)',
        borderColor: 'rgba(56,189,248,0.4)',
        borderWidth: 1,
        padding: [8, 12],
        textStyle: { color: '#F8FAFC', fontSize: 12 },
        axisPointer: {
          type: 'line',
          lineStyle: { color: 'rgba(255,255,255,0.35)', width: 1 },
        },
      },
      grid: commonGrid,
      xAxis: {
        type: 'category',
        data: timestamps,
        axisLine: { lineStyle: { color: 'rgba(255,255,255,0.15)' } },
        axisTick: { show: false },
        axisLabel: {
          color: '#CBD5E1',
          fontSize: 10,
          formatter: (_: string, idx: number) => labels[idx] || '',
          interval: Math.floor(timestamps.length / 4),
        },
      },
      yAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: 'rgba(255,255,255,0.1)' } },
        axisLabel: { color: '#CBD5E1', fontSize: 10 },
      },
    };

    const makeTitle = (text: string) => ({
      text,
      left: 0,
      top: 4,
      textStyle: {
        color: '#F8FAFC',
        fontSize: 14,
        fontWeight: 700,
        fontFamily: 'Outfit, sans-serif',
      },
    });

    const healthChart = echarts.init(healthRef.current, undefined, { renderer: 'canvas' });
    healthChart.setOption({
      ...commonOption,
      title: makeTitle('Avg Fleet Health'),
      yAxis: { ...commonOption.yAxis, max: 100, min: 0 },
      series: [
        {
          name: 'Health',
          type: 'line',
          smooth: true,
          showSymbol: true,
          symbol: 'circle',
          symbolSize: 7,
          areaStyle: {
            color: new (echarts as any).graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: 'rgba(14,165,233,0.85)' },
              { offset: 0.5, color: 'rgba(14,165,233,0.35)' },
              { offset: 1, color: 'rgba(14,165,233,0.05)' },
            ]),
          },
          lineStyle: {
            color: '#38BDF8',
            width: 3,
            shadowColor: 'rgba(56,189,248,0.6)',
            shadowBlur: 14,
          },
          itemStyle: {
            color: '#38BDF8',
            borderColor: '#FFFFFF',
            borderWidth: 2,
          },
          data: buckets.map((b) => b.avgHealth),
          markLine: playheadMarkLine,
        },
      ],
    });

    const nodesChart = echarts.init(nodesRef.current, undefined, { renderer: 'canvas' });
    nodesChart.setOption({
      ...commonOption,
      title: makeTitle('Node Status'),
      legend: {
        show: true,
        top: 4,
        right: 0,
        itemWidth: 10,
        itemHeight: 10,
        textStyle: { color: '#E2E8F0', fontSize: 10 },
      },
      series: [
        {
          name: 'Online',
          type: 'line',
          stack: 'nodes',
          areaStyle: { color: '#22C55E' },
          lineStyle: { width: 0 },
          showSymbol: false,
          data: buckets.map((b) => b.nodes.online),
          markLine: playheadMarkLine,
        },
        {
          name: 'Degraded',
          type: 'line',
          stack: 'nodes',
          areaStyle: { color: '#F59E0B' },
          lineStyle: { width: 0 },
          showSymbol: false,
          data: buckets.map((b) => b.nodes.degraded),
          markLine: playheadMarkLine,
        },
        {
          name: 'Offline',
          type: 'line',
          stack: 'nodes',
          areaStyle: { color: '#EF4444' },
          lineStyle: { width: 0 },
          showSymbol: false,
          data: buckets.map((b) => b.nodes.offline),
          markLine: playheadMarkLine,
        },
      ],
    });

    const eventsChart = echarts.init(eventsRef.current, undefined, { renderer: 'canvas' });
    eventsChart.setOption({
      ...commonOption,
      title: makeTitle('Events'),
      legend: {
        show: true,
        top: 4,
        right: 0,
        itemWidth: 10,
        itemHeight: 10,
        textStyle: { color: '#E2E8F0', fontSize: 10 },
      },
      series: [
        {
          name: 'Alerts',
          type: 'bar',
          stack: 'events',
          barWidth: '40%',
          itemStyle: { color: '#FBBF24', borderRadius: [3, 3, 0, 0] },
          data: buckets.map((b) => b.alerts),
          markLine: playheadMarkLine,
        },
        {
          name: 'Incidents',
          type: 'bar',
          stack: 'events',
          barWidth: '40%',
          itemStyle: { color: '#F87171', borderRadius: [3, 3, 0, 0] },
          data: buckets.map((b) => b.incidents),
          markLine: playheadMarkLine,
        },
        {
          name: 'Commands',
          type: 'bar',
          stack: 'events',
          barWidth: '40%',
          itemStyle: { color: '#60A5FA', borderRadius: [3, 3, 0, 0] },
          data: buckets.map((b) => b.commands),
          markLine: playheadMarkLine,
        },
      ],
    });

    chartsRef.current = [healthChart, nodesChart, eventsChart];

    const handleResize = () => {
      chartsRef.current.forEach((c) => c.resize());
    };
    window.addEventListener('resize', handleResize);

    return () => {
      window.removeEventListener('resize', handleResize);
      chartsRef.current.forEach((c) => c.dispose());
      chartsRef.current = [];
    };
  }, [buckets]);

  useEffect(() => {
    const currentIso = currentTime.toISOString();
    chartsRef.current.forEach((chart) => {
      const option = chart.getOption() as { series?: any[] };
      chart.setOption({
        series: option.series?.map((s: any) => ({
          ...s,
          markLine: {
            silent: true,
            symbol: ['none', 'none'],
            lineStyle: { color: '#ffffff', width: 2, type: 'dashed' },
            data: [{ xAxis: currentIso, label: { show: false } }],
          },
        })),
      });
    });
  }, [currentTime.getTime()]);

  const cardBase =
    'relative h-48 rounded-2xl border border-[rgba(56,189,248,0.18)] bg-[rgba(15,23,42,0.65)] p-3 overflow-hidden shadow-[0_4px_24px_rgba(0,0,0,0.35)]';

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
      <div className={cardBase}>
        <div className="absolute inset-x-0 top-0 h-0.5 bg-gradient-to-r from-transparent via-[var(--accent-blue)] to-transparent" />
        <div ref={healthRef} className="w-full h-full" />
      </div>
      <div className={cardBase}>
        <div className="absolute inset-x-0 top-0 h-0.5 bg-gradient-to-r from-transparent via-[var(--success)] to-transparent" />
        <div ref={nodesRef} className="w-full h-full" />
      </div>
      <div className={cardBase}>
        <div className="absolute inset-x-0 top-0 h-0.5 bg-gradient-to-r from-transparent via-[var(--warning)] to-transparent" />
        <div ref={eventsRef} className="w-full h-full" />
      </div>
    </div>
  );
}

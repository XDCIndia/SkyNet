'use client';

import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';

interface GeoConcentrationMapProps {
  /** Country-code (e.g. 'US') → peer count. */
  countries: Array<{ code: string; count: number; share: number }>;
}

/** Escape a value before interpolating it into an echarts HTML tooltip. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * World heatmap of peer geographic concentration (issue #434). Same world
 * map + echarts 'dark' theme pattern as PeerMapChart, but fed by the
 * decentralization report's per-country peer counts.
 */
export default function GeoConcentrationMap({ countries }: GeoConcentrationMapProps) {
  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstanceRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    if (!chartRef.current) return;

    const initChart = async () => {
      try {
        const response = await fetch('/world.json');
        if (!response.ok) throw new Error(`Failed to load world.json: ${response.status}`);
        const worldJson = await response.json();
        echarts.registerMap('world', worldJson);

        if (chartInstanceRef.current) {
          chartInstanceRef.current.dispose();
        }
        const chart = echarts.init(chartRef.current!, 'dark', { renderer: 'canvas' });
        chartInstanceRef.current = chart;

        const shareByCode = new Map(countries.map(c => [c.code.toUpperCase(), c.share]));
        const data = countries.map(c => ({
          name: c.code.toUpperCase(),
          value: c.count,
        }));

        chart.setOption({
          backgroundColor: 'transparent',
          tooltip: {
            trigger: 'item' as const,
            backgroundColor: 'rgba(17, 24, 39, 0.95)',
            borderColor: 'rgba(255, 255, 255, 0.06)',
            textStyle: { color: 'var(--text-primary)' },
            formatter: (params: any) => {
              const share = shareByCode.get(params.name) ?? 0;
              const count = params.value || 0;
              return [
                `<div style="color: var(--text-primary); font-weight: 500;">${escapeHtml(params.name)}</div>`,
                `<div style="color: var(--text-secondary);">Peers: <b style="color: var(--accent-blue);">${count}</b> (${(share * 100).toFixed(1)}%)</div>`,
              ].join('');
            },
          },
          visualMap: {
            show: false,
            min: 0,
            max: Math.max(1, ...data.map(d => d.value)),
            inRange: { color: ['var(--bg-card)', '#1a2332', 'var(--accent-blue)'] },
          },
          geo: {
            map: 'world',
            roam: true,
            zoom: 1.2,
            center: [10, 30] as [number, number],
            itemStyle: {
              areaColor: 'var(--bg-card)',
              borderColor: 'rgba(255, 255, 255, 0.06)',
              borderWidth: 0.5,
            },
            emphasis: { itemStyle: { areaColor: '#1a2332' }, label: { show: false } },
          },
          series: [
            {
              name: 'Peer Density',
              type: 'map' as const,
              map: 'world',
              geoIndex: 0,
              data,
              select: { disabled: true },
            },
          ],
        });

        const handleResize = () => chart.resize();
        window.addEventListener('resize', handleResize);
        return () => {
          window.removeEventListener('resize', handleResize);
          chart.dispose();
        };
      } catch (error) {
        console.error('Error initializing geo concentration map:', error);
      }
    };

    initChart();
  }, [countries]);

  return <div ref={chartRef} className="w-full h-[300px] sm:h-[350px]" />;
}

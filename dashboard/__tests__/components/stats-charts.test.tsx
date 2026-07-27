/**
 * Tests for components/stats/StatsCharts (#768 bounded chart window).
 *
 * The dashboard vitest environment is 'node', so these tests use
 * react-dom/server renderToString to assert the rendered SVG markup.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import StatsCharts, { sliceWindow } from '@/components/stats/StatsCharts';
import type { StatsChartSeries } from '@/lib/hooks/useWebSocket';

function makeSeries(length: number): StatsChartSeries {
  return {
    blockTime: Array.from({ length }, (_, i) => 2000 + i),
    difficulty: Array.from({ length }, (_, i) => String(1e15 + i)),
    txCount: Array.from({ length }, (_, i) => i),
    gasUsed: Array.from({ length }, (_, i) => i * 1000),
    labels: Array.from({ length }, (_, i) => 1000 + i),
  };
}

describe('sliceWindow', () => {
  it('#768: keeps only the latest 40 values and aligned labels', () => {
    const series = makeSeries(60);
    const windowed = sliceWindow(series.blockTime, series.labels);
    expect(windowed.values).toHaveLength(40);
    expect(windowed.labels).toHaveLength(40);
    expect(windowed.labels[0]).toBe(1020);
    expect(windowed.labels[39]).toBe(1059);
  });

  it('passes through short series unchanged', () => {
    const series = makeSeries(10);
    const windowed = sliceWindow(series.blockTime, series.labels);
    expect(windowed.values).toHaveLength(10);
    expect(windowed.labels[0]).toBe(1000);
  });
});

describe('StatsCharts', () => {
  it('renders empty state when no series is provided', () => {
    const html = renderToString(
      <StatsCharts
        series={null}
        histogram={[]}
        topMiners={[]}
        chainLabel="XDC Mainnet"
      />
    );
    expect(html).toContain('No data yet');
  });
});

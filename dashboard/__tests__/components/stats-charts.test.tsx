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
        chainLabel="XDC Mainnet"
      />
    );
    expect(html).toContain('No data yet');
  });

  // #925 step 6: a chain-wide absence (no fresh blocks) states the fact
  // ONCE, not several times across Block Time / Transactions / Gas Used /
  // Propagation — the epic's "one scope-level fact repeated N times
  // collapses to one line" principle, measured at 732px before this fix on
  // ?net=747.
  it('collapses the whole block to one line when the chain is stale, instead of repeated empty charts', () => {
    const html = renderToString(
      <StatsCharts
        series={null}
        histogram={[]}
        chainLabel="Network 747"
        stale
      />
    );
    const occurrences = (html.match(/No fresh blocks reported in the last hour/g) ?? []).length;
    expect(occurrences).toBe(1);
    expect(html).toContain('Block Charts');
    expect(html).not.toContain('Block Time');
    expect(html).not.toContain('Transactions per Block');
  });

  it('still renders the individual charts (not collapsed) when the chain is not stale, even with no data yet', () => {
    const html = renderToString(
      <StatsCharts
        series={null}
        histogram={[]}
        chainLabel="Network 747"
        stale={false}
      />
    );
    expect(html).toContain('Block Time');
    expect(html).toContain('Propagation Latency Histogram');
    expect((html.match(/No data yet/g) ?? []).length).toBeGreaterThan(1);
  });

  // ===========================================================================
  // #955 R7 — Difficulty and Top Miners are dropped (flat/uniform by
  // construction on XDPoS); the propagation chart is renamed to stop
  // colliding with the standalone "Block propagation" panel's own title.
  // ===========================================================================
  describe('#955 R7 — dropped charts and renamed propagation histogram', () => {
    it('never renders Difficulty or Top Miners, even with data available', () => {
      const html = renderToString(
        <StatsCharts
          series={makeSeries(10)}
          histogram={[{ bucketMs: 100, count: 3 }]}
          chainLabel="XDC Mainnet"
        />
      );
      expect(html).not.toContain('Difficulty');
      expect(html).not.toContain('Top Miners');
    });

    it('renames the propagation chart so it no longer collides with the "Block propagation" panel title', () => {
      const html = renderToString(
        <StatsCharts
          series={makeSeries(10)}
          histogram={[{ bucketMs: 100, count: 3 }, { bucketMs: 250, count: 5 }]}
          chainLabel="XDC Mainnet"
        />
      );
      expect(html).toContain('Propagation Latency Histogram');
      expect(html).not.toContain('>Block Propagation<');
    });

    it('states n (total samples across all buckets) next to the histogram', () => {
      const html = renderToString(
        <StatsCharts
          series={makeSeries(10)}
          histogram={[{ bucketMs: 100, count: 3 }, { bucketMs: 250, count: 5 }]}
          chainLabel="XDC Mainnet"
        />
      );
      expect(html.replace(/<!--\s*-->/g, '')).toContain('n = 8 node reports');
    });
  });
});

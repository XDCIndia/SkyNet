/**
 * Unit tests for lib/oracle-deviation.ts (#753)
 *
 * Covers the pure price extraction (JSON path walking), deviation math
 * against the median reference, the deviation/depeg assessment thresholds,
 * and watch-list configuration. Probing, persistence, and alerting are thin
 * wrappers and are not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  assessAsset,
  computeDeviation,
  extractPrice,
  getDeviationThresholds,
  getWatchedAssets,
  median,
  DEFAULT_WATCHED_ASSETS,
  DEFAULT_DEVIATION_WARN_PCT,
  DEFAULT_DEVIATION_CRITICAL_PCT,
} from '@/lib/oracle-deviation';

const THRESHOLDS = {
  warnPct: DEFAULT_DEVIATION_WARN_PCT,       // 2%
  criticalPct: DEFAULT_DEVIATION_CRITICAL_PCT, // 5%
  depegWarnPct: 1,
  depegCriticalPct: 3,
};

function assess(overrides: Partial<Parameters<typeof assessAsset>[0]> = {}) {
  return assessAsset({
    samples: [
      { source: 'a', price: 1.0 },
      { source: 'b', price: 1.0 },
    ],
    pegUsd: null,
    ...THRESHOLDS,
    ...overrides,
  });
}

describe('extractPrice', () => {
  it('walks a dot-separated path to a numeric field', () => {
    expect(extractPrice({ 'xdce-crowd-sale': { usd: 0.0312 } }, 'xdce-crowd-sale.usd')).toBe(0.0312);
  });

  it('accepts numeric strings', () => {
    expect(extractPrice({ quotes: { USD: { price: '1.0001' } } }, 'quotes.USD.price')).toBeCloseTo(1.0001);
  });

  it('rejects missing paths, malformed values, and non-positive prices', () => {
    expect(extractPrice({ a: {} }, 'a.b.c')).toBeNull();
    expect(extractPrice(null, 'a')).toBeNull();
    expect(extractPrice({ a: 'garbage' }, 'a')).toBeNull();
    expect(extractPrice({ a: 0 }, 'a')).toBeNull();
    expect(extractPrice({ a: -5 }, 'a')).toBeNull();
    expect(extractPrice({ a: NaN }, 'a')).toBeNull();
  });
});

describe('median', () => {
  it('returns the middle value for odd counts', () => {
    expect(median([3, 1, 2])).toBe(2);
  });

  it('averages the two middle values for even counts', () => {
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });
});

describe('computeDeviation', () => {
  it('returns null with fewer than two samples', () => {
    expect(computeDeviation([])).toBeNull();
    expect(computeDeviation([{ source: 'a', price: 1.0 }])).toBeNull();
  });

  it('computes per-source deviation against the median reference', () => {
    const result = computeDeviation([
      { source: 'a', price: 1.0 },
      { source: 'b', price: 1.1 },
      { source: 'c', price: 1.2 },
    ]);
    expect(result).not.toBeNull();
    expect(result!.referencePrice).toBeCloseTo(1.1);
    expect(result!.maxDeviationPct).toBeCloseTo((0.1 / 1.1) * 100);
    expect(result!.perSource.find((s) => s.source === 'b')!.deviationPct).toBe(0);
  });
});

describe('assessAsset', () => {
  it('reports insufficient_sources without two healthy samples', () => {
    const a = assess({ samples: [{ source: 'a', price: 1.0 }] });
    expect(a.status).toBe('insufficient_sources');
    expect(a.referencePrice).toBeNull();
  });

  it('reports ok when sources agree', () => {
    const a = assess({
      samples: [
        { source: 'a', price: 1.0 },
        { source: 'b', price: 1.01 },
      ],
    });
    expect(a.status).toBe('ok');
    expect(a.maxDeviationPct).toBeCloseTo((0.005 / 1.005) * 100);
  });

  it('flags diverged past the warn threshold', () => {
    const a = assess({
      samples: [
        { source: 'a', price: 1.0 },
        { source: 'b', price: 1.06 }, // median 1.03 → 2.91% off
      ],
    });
    expect(a.status).toBe('diverged');
  });

  it('flags severely_diverged past the critical threshold', () => {
    const a = assess({
      samples: [
        { source: 'a', price: 1.0 },
        { source: 'b', price: 1.2 }, // median 1.1 → 9.09% off
      ],
    });
    expect(a.status).toBe('severely_diverged');
  });

  it('detects a depeg against the configured peg target', () => {
    const a = assess({
      samples: [
        { source: 'a', price: 0.985 },
        { source: 'b', price: 0.984 },
      ],
      pegUsd: 1.0,
    });
    expect(a.status).toBe('depegged');
    expect(a.depegPct).toBeCloseTo(1.55);
  });

  it('detects a severe depeg', () => {
    const a = assess({
      samples: [
        { source: 'a', price: 0.95 },
        { source: 'b', price: 0.951 },
      ],
      pegUsd: 1.0,
    });
    expect(a.status).toBe('severely_depegged');
  });

  it('escalates divergence to severe depeg when the peg break dominates', () => {
    const a = assess({
      samples: [
        { source: 'a', price: 0.94 },
        { source: 'b', price: 0.96 }, // sources diverge AND off-peg
      ],
      pegUsd: 1.0,
    });
    expect(a.status).toBe('severely_depegged');
    expect(a.depegPct).toBeCloseTo(5);
  });

  it('does not flag depeg for assets without a peg', () => {
    const a = assess({
      samples: [
        { source: 'a', price: 100 },
        { source: 'b', price: 100.5 },
      ],
      pegUsd: null,
    });
    expect(a.status).toBe('ok');
    expect(a.depegPct).toBeNull();
  });
});

describe('getWatchedAssets', () => {
  it('defaults to XDC and USDT with two sources each', () => {
    const assets = getWatchedAssets({});
    expect(assets).toEqual(DEFAULT_WATCHED_ASSETS);
    expect(assets.map((a) => a.symbol)).toEqual(['XDC', 'USDT']);
    for (const asset of assets) {
      expect(asset.sources.length).toBeGreaterThanOrEqual(2);
    }
    expect(assets.find((a) => a.symbol === 'USDT')!.pegUsd).toBe(1.0);
    expect(assets.find((a) => a.symbol === 'XDC')!.pegUsd).toBeNull();
  });

  it('honours a PRICE_WATCH_ASSETS JSON override', () => {
    const custom = [
      {
        symbol: 'USDC',
        pegUsd: 1.0,
        depegWarnPct: 0.5,
        depegCriticalPct: 2,
        sources: [
          { name: 'dex-twap', kind: 'dex', url: 'https://dex.example/twap', path: 'twap' },
          { name: 'oracle', kind: 'oracle', url: 'https://oracle.example/price', path: 'answer' },
        ],
      },
    ];
    const assets = getWatchedAssets({ PRICE_WATCH_ASSETS: JSON.stringify(custom) });
    expect(assets).toHaveLength(1);
    expect(assets[0]!.symbol).toBe('USDC');
    expect(assets[0]!.sources.map((s) => s.kind)).toEqual(['dex', 'oracle']);
  });

  it('falls back to defaults on invalid JSON or invalid shapes', () => {
    expect(getWatchedAssets({ PRICE_WATCH_ASSETS: 'not json' })).toEqual(DEFAULT_WATCHED_ASSETS);
    expect(getWatchedAssets({ PRICE_WATCH_ASSETS: '[]' })).toEqual(DEFAULT_WATCHED_ASSETS);
    expect(getWatchedAssets({ PRICE_WATCH_ASSETS: '[{"symbol":"X"}]' })).toEqual(DEFAULT_WATCHED_ASSETS);
  });
});

describe('getDeviationThresholds', () => {
  it('defaults to 2% warn / 5% critical', () => {
    expect(getDeviationThresholds({})).toEqual({ warnPct: 2, criticalPct: 5 });
  });

  it('honours env overrides and rejects non-positive values', () => {
    expect(
      getDeviationThresholds({ PRICE_DEVIATION_WARN_PCT: '1.5', PRICE_DEVIATION_CRITICAL_PCT: '4' })
    ).toEqual({ warnPct: 1.5, criticalPct: 4 });
    expect(
      getDeviationThresholds({ PRICE_DEVIATION_WARN_PCT: '-1', PRICE_DEVIATION_CRITICAL_PCT: 'garbage' })
    ).toEqual({ warnPct: 2, criticalPct: 5 });
  });
});

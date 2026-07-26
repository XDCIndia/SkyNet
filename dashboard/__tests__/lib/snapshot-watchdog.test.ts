/**
 * Unit tests for lib/snapshot-watchdog.ts (#728)
 *
 * Covers the pure assessment logic (staleness thresholds, shrink detection,
 * unreachable / missing-header cases) and endpoint configuration. Probing,
 * persistence, and alerting are thin wrappers and are not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  assessSnapshot,
  getSnapshotEndpoints,
  getSnapshotThresholds,
  DEFAULT_MAINNET_SNAPSHOT_URL,
  DEFAULT_APOTHEM_SNAPSHOT_URL,
  DEFAULT_STALE_WARN_SECONDS,
  DEFAULT_STALE_CRITICAL_SECONDS,
} from '@/lib/snapshot-watchdog';

const HOUR = 3600;
const NOW = 1_800_000_000_000; // fixed evaluation instant for determinism
const GB = 1e9;

const THRESHOLDS = {
  staleWarnSeconds: DEFAULT_STALE_WARN_SECONDS,       // 36h
  staleCriticalSeconds: DEFAULT_STALE_CRITICAL_SECONDS, // 72h
  shrinkTolerancePercent: 1,
};

function assess(overrides: Partial<Parameters<typeof assessSnapshot>[0]> = {}) {
  return assessSnapshot({
    reachable: true,
    lastModifiedMs: NOW - 12 * HOUR * 1000, // fresh by default
    sizeBytes: 100 * GB,
    previousSizeBytes: 100 * GB,
    nowMs: NOW,
    ...THRESHOLDS,
    ...overrides,
  });
}

describe('assessSnapshot', () => {
  it('flags unreachable endpoints without touching freshness state', () => {
    const a = assess({ reachable: false, lastModifiedMs: null, sizeBytes: null });
    expect(a.status).toBe('unreachable');
    expect(a.ageSeconds).toBeNull();
    expect(a.shrunk).toBe(false);
  });

  it('reports ok when the snapshot is younger than the warn threshold', () => {
    const a = assess({ lastModifiedMs: NOW - (THRESHOLDS.staleWarnSeconds - 1) * 1000 });
    expect(a.status).toBe('ok');
    expect(a.ageSeconds).toBe(THRESHOLDS.staleWarnSeconds - 1);
  });

  it('reports stale past the warn threshold', () => {
    const a = assess({ lastModifiedMs: NOW - 48 * HOUR * 1000 });
    expect(a.status).toBe('stale');
    expect(a.ageSeconds).toBe(48 * HOUR);
  });

  it('reports very_stale past the critical threshold', () => {
    const a = assess({ lastModifiedMs: NOW - THRESHOLDS.staleCriticalSeconds * 1000 });
    expect(a.status).toBe('very_stale');
  });

  it('reports unknown when Last-Modified is missing', () => {
    const a = assess({ lastModifiedMs: null });
    expect(a.status).toBe('unknown');
    expect(a.ageSeconds).toBeNull();
  });

  it('treats a future Last-Modified (clock skew) as unknown, not negative age', () => {
    const a = assess({ lastModifiedMs: NOW + 60_000 });
    expect(a.status).toBe('unknown');
    expect(a.ageSeconds).toBeNull();
  });

  it('flags a size regression beyond the tolerance as shrunk', () => {
    const a = assess({ sizeBytes: 90 * GB, previousSizeBytes: 100 * GB });
    expect(a.shrunk).toBe(true);
    expect(a.shrinkPercent).toBeCloseTo(10, 5);
  });

  it('ignores a size regression within the tolerance', () => {
    const a = assess({ sizeBytes: 99.5 * GB, previousSizeBytes: 100 * GB });
    expect(a.shrunk).toBe(false);
    expect(a.shrinkPercent).toBeCloseTo(0.5, 5);
  });

  it('does not flag growth or a steady size as shrunk', () => {
    expect(assess({ sizeBytes: 110 * GB, previousSizeBytes: 100 * GB }).shrunk).toBe(false);
    expect(assess({ sizeBytes: 100 * GB, previousSizeBytes: 100 * GB }).shrunk).toBe(false);
  });

  it('cannot judge shrinkage without a previous observation', () => {
    const a = assess({ previousSizeBytes: null });
    expect(a.shrunk).toBe(false);
    expect(a.shrinkPercent).toBeNull();
  });

  it('still detects shrinkage when freshness is unknown', () => {
    const a = assess({ lastModifiedMs: null, sizeBytes: 50 * GB, previousSizeBytes: 100 * GB });
    expect(a.status).toBe('unknown');
    expect(a.shrunk).toBe(true);
  });
});

describe('getSnapshotEndpoints', () => {
  it('defaults to the official mainnet and Apothem snapshot URLs', () => {
    const endpoints = getSnapshotEndpoints({});
    expect(endpoints).toEqual([
      { name: 'mainnet', url: DEFAULT_MAINNET_SNAPSHOT_URL },
      { name: 'apothem', url: DEFAULT_APOTHEM_SNAPSHOT_URL },
    ]);
  });

  it('honours env overrides', () => {
    const endpoints = getSnapshotEndpoints({
      SNAPSHOT_MAINNET_URL: 'https://mirror.example/mainnet.tar',
      SNAPSHOT_APOTHEM_URL: 'https://mirror.example/apothem.tar',
    });
    expect(endpoints[0]?.url).toBe('https://mirror.example/mainnet.tar');
    expect(endpoints[1]?.url).toBe('https://mirror.example/apothem.tar');
  });
});

describe('getSnapshotThresholds', () => {
  it('uses defaults when env is unset', () => {
    const t = getSnapshotThresholds({});
    expect(t.staleWarnSeconds).toBe(DEFAULT_STALE_WARN_SECONDS);
    expect(t.staleCriticalSeconds).toBe(DEFAULT_STALE_CRITICAL_SECONDS);
    expect(t.shrinkTolerancePercent).toBeGreaterThan(0);
  });

  it('parses env overrides and falls back on garbage', () => {
    const t = getSnapshotThresholds({
      SNAPSHOT_STALE_WARN_SECONDS: '3600',
      SNAPSHOT_STALE_CRITICAL_SECONDS: 'bogus',
    });
    expect(t.staleWarnSeconds).toBe(3600);
    expect(t.staleCriticalSeconds).toBe(DEFAULT_STALE_CRITICAL_SECONDS);
  });
});

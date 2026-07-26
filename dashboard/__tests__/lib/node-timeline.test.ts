/**
 * Unit tests for lib/node-timeline.ts (#493)
 * Merge/ordering logic, stall detection, heartbeat downsampling, severity
 * normalization — pure functions, no db mocks needed.
 */

import { describe, it, expect } from 'vitest';
import {
  buildTimeline,
  mergeEvents,
  compareEvents,
  detectStalls,
  heartbeatEvents,
  incidentEvents,
  alertEvents,
  restartEvents,
  normalizeSeverity,
  ALL_KINDS,
  type TimelineEvent,
  type MetricSample,
} from '@/lib/node-timeline';

const T0 = Date.parse('2026-01-01T00:00:00Z');
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();
const MIN = 60 * 1000;

function metric(offsetMs: number, height: number | string | null): MetricSample {
  return { collected_at: iso(offsetMs), block_height: height };
}

// ===========================================================================
// detectStalls
// ===========================================================================

describe('detectStalls', () => {
  it('flags a flat block-height run longer than the minimum duration', () => {
    const samples = [
      metric(0, 100),
      metric(1 * MIN, 100),
      metric(2 * MIN, 100),
      metric(3 * MIN, 100),
      metric(4 * MIN, 101), // run ends
    ];
    const stalls = detectStalls(samples, 2 * MIN);
    expect(stalls).toHaveLength(1);
    expect(stalls[0]!).toMatchObject({
      kind: 'stall',
      timestamp: iso(0),
      severity: 'warning',
    });
    expect(stalls[0]!.details).toMatchObject({ blockHeight: 100, durationMs: 3 * MIN });
    expect(stalls[0]!.title).toContain('100');
  });

  it('does not flag a run shorter than the minimum duration', () => {
    const samples = [metric(0, 100), metric(1 * MIN, 100), metric(2 * MIN, 101)];
    expect(detectStalls(samples, 2 * MIN)).toHaveLength(0);
  });

  it('does not flag a single sample (zero-duration run)', () => {
    expect(detectStalls([metric(0, 100)], 0)).toHaveLength(0);
  });

  it('detects multiple disjoint stall runs', () => {
    const samples = [
      metric(0, 100), metric(3 * MIN, 100),          // stall at 100
      metric(4 * MIN, 101), metric(5 * MIN, 102),     // advancing
      metric(6 * MIN, 103), metric(20 * MIN, 103),    // long stall at 103 → critical
    ];
    const stalls = detectStalls(samples, 2 * MIN);
    expect(stalls).toHaveLength(2);
    expect(stalls[0]!.details?.blockHeight).toBe(100);
    expect(stalls[0]!.severity).toBe('warning');
    expect(stalls[1]!.details?.blockHeight).toBe(103);
    expect(stalls[1]!.severity).toBe('critical'); // ≥ 10 min
  });

  it('breaks runs on null/unparseable block heights', () => {
    const samples = [
      metric(0, 100),
      metric(1 * MIN, null),
      metric(2 * MIN, 'not-a-number'),
      metric(3 * MIN, 100),
    ];
    // null + garbage split what would otherwise be a 3-minute flat run
    expect(detectStalls(samples, 2 * MIN)).toHaveLength(0);
  });

  it('accepts string block heights (pg BIGINT comes back as string)', () => {
    const samples = [metric(0, '200'), metric(5 * MIN, '200')];
    const stalls = detectStalls(samples, 2 * MIN);
    expect(stalls).toHaveLength(1);
    expect(stalls[0]!.details?.blockHeight).toBe(200);
  });

  it('handles unsorted input', () => {
    const samples = [metric(4 * MIN, 100), metric(0, 100), metric(1 * MIN, 101), metric(2 * MIN, 100)];
    const stalls = detectStalls(samples, 2 * MIN);
    expect(stalls).toHaveLength(1);
    expect(stalls[0]!.timestamp).toBe(iso(2 * MIN));
  });

  it('returns empty for empty input', () => {
    expect(detectStalls([])).toEqual([]);
  });
});

// ===========================================================================
// heartbeatEvents (downsampling)
// ===========================================================================

describe('heartbeatEvents', () => {
  it('keeps at most one heartbeat per bucket, preferring the most recent', () => {
    const bucketMs = 5 * MIN;
    const samples = [
      metric(0, 100),
      metric(1 * MIN, 101),
      metric(2 * MIN, 102),      // same bucket as 0/1m — most recent wins
      metric(6 * MIN, 103),      // next bucket
    ];
    const events = heartbeatEvents(samples, bucketMs);
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.details?.blockHeight)).toEqual([103, 102]);
  });

  it('produces info-severity events with host metrics in details', () => {
    const events = heartbeatEvents([
      { collected_at: iso(0), block_height: 7, peer_count: 25, cpu_percent: 12.5, memory_percent: 40, disk_percent: 55 },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]!).toMatchObject({
      kind: 'heartbeat',
      severity: 'info',
      title: 'Heartbeat — block 7',
      details: { blockHeight: 7, peerCount: 25, cpuPercent: 12.5, diskPercent: 55 },
    });
  });

  it('handles null block height', () => {
    const events = heartbeatEvents([metric(0, null)]);
    expect(events[0]!.title).toBe('Heartbeat');
    expect(events[0]!.details?.blockHeight).toBeNull();
  });
});

// ===========================================================================
// source converters
// ===========================================================================

describe('source converters', () => {
  it('maps incidents with normalized severity and resolution info', () => {
    const events = incidentEvents([
      { id: 42, type: 'block_stall', severity: 'critical', title: 'Node stalled', status: 'active', detected_at: iso(0), resolved_at: null },
      { id: 43, type: 'peer_drop', severity: 'bogus', title: null, status: 'resolved', detected_at: iso(MIN), resolved_at: iso(2 * MIN) },
    ]);
    expect(events[0]!).toMatchObject({ id: 'incident:42', kind: 'incident', severity: 'critical', title: 'Node stalled' });
    expect(events[1]!).toMatchObject({ id: 'incident:43', severity: 'info', title: 'peer_drop' });
    expect(events[1]!.details?.resolvedAt).toBe(iso(2 * MIN));
  });

  it('maps alerts with rule type', () => {
    const events = alertEvents([
      { id: 7, severity: 'warning', title: 'Disk > 90%', status: 'active', rule_type: 'disk_usage', triggered_at: iso(0), resolved_at: null },
    ]);
    expect(events[0]!).toMatchObject({
      id: 'alert:7', kind: 'alert', severity: 'warning', title: 'Disk > 90%',
      details: { ruleType: 'disk_usage', status: 'active' },
    });
  });

  it('maps restarts with result-derived severity', () => {
    const events = restartEvents([
      { id: 'a', restarted_at: iso(0), reason: 'auto-heal', restart_type: 'soft', result: 'success' },
      { id: 'b', restarted_at: iso(MIN), reason: null, restart_type: 'hard', result: 'failed' },
      { id: 'c', restarted_at: iso(2 * MIN), reason: null, restart_type: null, result: null },
    ]);
    expect(events[0]!.severity).toBe('info');
    expect(events[0]!.title).toBe('Node restart (soft) — success');
    expect(events[1]!.severity).toBe('critical');
    expect(events[2]!.severity).toBe('warning'); // pending default
    expect(events[2]!.title).toBe('Node restart (soft) — pending');
  });

  it('clips overlong operator-controlled titles', () => {
    const events = incidentEvents([
      { id: 1, type: null, severity: 'info', title: 'x'.repeat(500), status: 'active', detected_at: iso(0) },
    ]);
    expect(events[0]!.title.length).toBeLessThanOrEqual(200);
  });
});

describe('normalizeSeverity', () => {
  it.each([
    ['critical', 'critical'], ['CRITICAL', 'critical'],
    ['warning', 'warning'], ['Warning', 'warning'],
    ['info', 'info'], ['error', 'info'], [null, 'info'], [undefined, 'info'], ['', 'info'],
  ] as const)('maps %s → %s', (input, expected) => {
    expect(normalizeSeverity(input)).toBe(expected);
  });
});

// ===========================================================================
// mergeEvents / compareEvents — ordering
// ===========================================================================

describe('mergeEvents ordering', () => {
  const ev = (id: string, kind: TimelineEvent['kind'], offsetMs: number): TimelineEvent => ({
    id, kind, timestamp: iso(offsetMs), severity: 'info', title: id,
  });

  it('sorts newest first across mixed kinds', () => {
    const merged = mergeEvents([
      ev('a', 'heartbeat', 0),
      ev('b', 'incident', 2 * MIN),
      ev('c', 'restart', 1 * MIN),
      ev('d', 'alert', 3 * MIN),
    ]);
    expect(merged.map((e) => e.id)).toEqual(['d', 'b', 'c', 'a']);
  });

  it('breaks timestamp ties by kind priority (incident > alert > stall > restart > heartbeat)', () => {
    const merged = mergeEvents([
      ev('hb', 'heartbeat', 0),
      ev('st', 'stall', 0),
      ev('al', 'alert', 0),
      ev('rs', 'restart', 0),
      ev('in', 'incident', 0),
    ]);
    expect(merged.map((e) => e.kind)).toEqual(['incident', 'alert', 'stall', 'restart', 'heartbeat']);
  });

  it('breaks remaining ties deterministically by id', () => {
    const merged = mergeEvents([ev('b', 'alert', 0), ev('a', 'alert', 0)]);
    expect(merged.map((e) => e.id)).toEqual(['a', 'b']);
    // comparator is symmetric-safe
    expect(compareEvents(ev('a', 'alert', 0), ev('a', 'alert', 0))).toBe(0);
  });

  it('applies the limit after sorting', () => {
    const merged = mergeEvents(
      [ev('a', 'heartbeat', 0), ev('b', 'heartbeat', MIN), ev('c', 'heartbeat', 2 * MIN)],
      { limit: 2 }
    );
    expect(merged.map((e) => e.id)).toEqual(['c', 'b']);
  });

  it('filters by kinds', () => {
    const merged = mergeEvents(
      [ev('a', 'heartbeat', 0), ev('b', 'incident', MIN), ev('c', 'restart', 2 * MIN)],
      { kinds: ['incident', 'restart'] }
    );
    expect(merged.map((e) => e.id)).toEqual(['c', 'b']);
  });
});

// ===========================================================================
// buildTimeline — end-to-end merge
// ===========================================================================

describe('buildTimeline', () => {
  it('interleaves all five event kinds in reverse-chronological order', () => {
    const events = buildTimeline(
      {
        metrics: [metric(0, 100), metric(10 * MIN, 100)], // heartbeat + stall
        incidents: [{ id: 1, type: 't', severity: 'critical', title: 'inc', status: 'active', detected_at: iso(5 * MIN) }],
        alerts: [{ id: 2, severity: 'warning', title: 'al', status: 'active', triggered_at: iso(3 * MIN) }],
        restarts: [{ id: 'r1', restarted_at: iso(8 * MIN), reason: 'x', restart_type: 'soft', result: 'success' }],
      },
      { heartbeatBucketMs: 5 * MIN }
    );

    const kinds = events.map((e) => e.kind);
    expect(new Set(kinds)).toEqual(new Set(ALL_KINDS));
    // reverse-chronological invariant
    for (let i = 1; i < events.length; i++) {
      expect(Date.parse(events[i - 1]!.timestamp)).toBeGreaterThanOrEqual(Date.parse(events[i]!.timestamp));
    }
    expect(events[0]!.kind).toBe('heartbeat'); // 10 min mark is newest
  });

  it('handles empty input', () => {
    expect(buildTimeline({})).toEqual([]);
    expect(buildTimeline({ metrics: [], incidents: [], alerts: [], restarts: [] })).toEqual([]);
  });

  it('respects kinds and limit together', () => {
    const events = buildTimeline(
      {
        metrics: [metric(0, 1), metric(30 * MIN, 1)],
        incidents: [{ id: 1, type: 't', severity: 'info', title: 'i', status: 'active', detected_at: iso(MIN) }],
      },
      { kinds: ['stall'], limit: 10 }
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('stall');
  });
});

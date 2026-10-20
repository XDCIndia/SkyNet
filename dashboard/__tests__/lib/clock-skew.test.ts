import { describe, it, expect, vi } from 'vitest';
import {
  computeClockOffsetMs,
  evaluateClockSkew,
  MAX_CLOCK_OFFSET_MS,
} from '@/lib/clock-skew';
import { clockOffsetMedians } from '@/lib/db/queries/node-metrics-internal';

describe('computeClockOffsetMs (#1149)', () => {
  const now = Date.parse('2026-10-20T12:00:00Z');

  it('prefers the agent-measured offset and rounds it', () => {
    expect(computeClockOffsetMs({ clockOffsetMs: 12.6, reportedAt: '2026-10-20T12:00:09Z' }, now)).toBe(13);
  });
  it('falls back to reported timestamp minus receive time', () => {
    expect(computeClockOffsetMs({ reportedAt: '2026-10-20T12:00:04Z' }, now)).toBe(4000);
    expect(computeClockOffsetMs({ reportedAt: '2026-10-20T11:59:58Z' }, now)).toBe(-2000);
  });
  it('is null for non-finite, out-of-range or missing input', () => {
    expect(computeClockOffsetMs({}, now)).toBeNull();
    expect(computeClockOffsetMs({ clockOffsetMs: NaN }, now)).toBeNull();
    expect(computeClockOffsetMs({ clockOffsetMs: Infinity }, now)).toBeNull();
    expect(computeClockOffsetMs({ clockOffsetMs: MAX_CLOCK_OFFSET_MS + 1 }, now)).toBeNull();
    expect(computeClockOffsetMs({ clockOffsetMs: '5' }, now)).toBeNull();
    expect(computeClockOffsetMs({ reportedAt: 'not a date' }, now)).toBeNull();
    expect(computeClockOffsetMs({ reportedAt: '2020-01-01T00:00:00Z' }, now)).toBeNull();
  });
  it('an invalid explicit offset does not mask a valid timestamp', () => {
    expect(computeClockOffsetMs({ clockOffsetMs: NaN, reportedAt: '2026-10-20T12:00:01Z' }, now)).toBe(1000);
  });
});

describe('replay / stale heartbeats yield no sample (#1149)', () => {
  const now = Date.parse('2026-10-20T12:00:00Z');
  it('ignores heartbeats flagged replay, even with an offset or sent_at', () => {
    expect(computeClockOffsetMs({ replay: true, clockOffsetMs: 5, sentAt: '2026-10-20T11:00:00Z' }, now)).toBeNull();
  });
  it('uses sent_at exactly when present', () => {
    expect(computeClockOffsetMs({ sentAt: '2026-10-20T12:00:03.250Z', reportedAt: '2026-10-20T12:00:03Z' }, now)).toBe(3250);
  });
  it('legacy timestamp beyond the sanity bound is not a sample (old spooled body)', () => {
    expect(computeClockOffsetMs({ reportedAt: '2026-10-20T11:50:00Z' }, now)).toBeNull();
  });
  it('legacy timestamp older than the newest seen is not a sample', () => {
    const last = Date.parse('2026-10-20T12:00:00Z');
    expect(computeClockOffsetMs({ reportedAt: '2026-10-20T11:59:40Z', lastReportedMs: last }, now)).toBeNull();
    expect(computeClockOffsetMs({ reportedAt: '2026-10-20T12:00:00Z', lastReportedMs: last }, now)).toBe(0);
  });
});

describe('evaluateClockSkew (#1149)', () => {
  const row = (nodeId: string, medianMs: number, samples = 5) => ({ nodeId, nodeName: nodeId, medianMs, samples });

  it('fires on absolute offset above the threshold, both directions', () => {
    const out = evaluateClockSkew([row('ahead', 4200), row('behind', -3000), row('ok', 340), row('edge', 2000)], 2000);
    expect(out.map((b) => b.nodeId)).toEqual(['ahead', 'behind']);
    expect(out[0]!.value).toBe(4200);
    expect(out[1]!.message).toContain('behind');
  });
  it('never fires without enough measurements', () => {
    expect(evaluateClockSkew([row('few', 99_999, 2), row('nan', NaN)], 2000)).toEqual([]);
    expect(evaluateClockSkew([], 2000)).toEqual([]);
  });
  it('defaults to 2000 ms when the threshold is not positive', () => {
    expect(evaluateClockSkew([row('n', 2500)], 0)).toHaveLength(1);
    expect(evaluateClockSkew([row('n', 1500)], 0)).toHaveLength(0);
  });
});

describe('clockOffsetMedians query', () => {
  it('ignores NULL offsets and binds the window (and node)', async () => {
    const exec = vi.fn().mockResolvedValue({ rows: [] });
    await clockOffsetMedians(exec, 5);
    await clockOffsetMedians(exec, 5, 'node-1');
    expect(exec.mock.calls[0]![0]).toContain('clock_offset_ms IS NOT NULL');
    expect(exec.mock.calls[0]![1]).toEqual([5]);
    expect(exec.mock.calls[1]![1]).toEqual([5, 'node-1']);
  });
});

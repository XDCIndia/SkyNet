import { describe, it, expect } from 'vitest';
import {
  ANNOTATION_COLORS,
  ANNOTATION_TYPES,
  positionAnnotations,
} from '@/lib/annotations';

// #693: positionAnnotations maps timestamped events onto a chart window.

const START = new Date('2026-07-01T00:00:00Z').getTime();
const END = new Date('2026-07-02T00:00:00Z').getTime();

describe('positionAnnotations (#693)', () => {
  it('maps in-window annotations to fractional positions', () => {
    const result = positionAnnotations(
      [
        { occurredAt: '2026-07-01T12:00:00Z', type: 'release', title: 'v2.6.8' },
        { occurredAt: START, type: 'upgrade', title: 'fork' },
        { occurredAt: END, type: 'incident', title: 'outage' },
      ],
      START,
      END
    );

    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ position: 0, type: 'upgrade', title: 'fork' });
    expect(result[1]).toEqual({ position: 0.5, type: 'release', title: 'v2.6.8' });
    expect(result[2]).toEqual({ position: 1, type: 'incident', title: 'outage' });
  });

  it('drops annotations outside the window', () => {
    const result = positionAnnotations(
      [
        { occurredAt: '2026-06-30T23:59:59Z', type: 'release', title: 'before' },
        { occurredAt: '2026-07-02T00:00:01Z', type: 'release', title: 'after' },
      ],
      START,
      END
    );
    expect(result).toHaveLength(0);
  });

  it('drops unknown types and unparseable timestamps', () => {
    const result = positionAnnotations(
      [
        { occurredAt: '2026-07-01T12:00:00Z', type: 'bogus', title: 'unknown type' },
        { occurredAt: 'not-a-date', type: 'release', title: 'bad time' },
      ],
      START,
      END
    );
    expect(result).toHaveLength(0);
  });

  it('returns empty for a degenerate window', () => {
    expect(
      positionAnnotations(
        [{ occurredAt: START, type: 'release', title: 'x' }],
        START,
        START
      )
    ).toEqual([]);
    expect(positionAnnotations([], START, END)).toEqual([]);
  });

  it('accepts Date and epoch-millis timestamps', () => {
    const result = positionAnnotations(
      [{ occurredAt: new Date('2026-07-01T12:00:00Z'), type: 'config_change', title: 't' }],
      START,
      END
    );
    expect(result[0]?.position).toBe(0.5);
  });

  it('has a color for every annotation type', () => {
    for (const type of ANNOTATION_TYPES) {
      expect(ANNOTATION_COLORS[type]).toBeTruthy();
    }
  });
});

import { describe, it, expect } from 'vitest';
import { encodeCursor, decodeCursor, buildPage, clampLimit } from '@/lib/pagination';

describe('pagination cursor', () => {
  it('round-trips and is opaque url-safe', () => {
    const c = encodeCursor('2026-01-01T00:00:00.123456+00', 42);
    expect(c).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(c)).toEqual({ sortKey: '2026-01-01T00:00:00.123456+00', id: 42 });
    expect(decodeCursor(encodeCursor(null, 'abc'))).toEqual({ sortKey: null, id: 'abc' });
  });
  it('rejects bad input', () => {
    for (const bad of ['', '!!', '12', 'e30', encodeCursor('x', 1) + '=', 'a'.repeat(600),
      Buffer.from('[1,2,3]').toString('base64url'), Buffer.from('[{},1]').toString('base64url')]) {
      expect(decodeCursor(bad)).toBeNull();
    }
  });
  it('pages a sorted list without gaps or repeats', () => {
    const all = Array.from({ length: 11 }, (_, i) => ({ id: 11 - i, t: String(900 - Math.floor(i / 2)) }));
    const seen: number[] = [];
    let cur: ReturnType<typeof decodeCursor> = null;
    for (let guard = 0; guard < 10; guard++) {
      const c = cur;
      const rows = all
        .filter((r) => !c || r.t < String(c.sortKey) || (r.t === c.sortKey && r.id < Number(c.id)))
        .slice(0, 4);
      const p = buildPage(rows, 3, (r) => ({ sortKey: r.t, id: r.id }));
      seen.push(...p.items.map((r) => r.id));
      if (!p.nextCursor) break;
      cur = decodeCursor(p.nextCursor);
    }
    expect(seen).toEqual(all.map((r) => r.id));
  });
  it('clamps limit', () => {
    expect(clampLimit('9999')).toBe(500);
    expect(clampLimit('0')).toBe(1);
    expect(clampLimit(null)).toBe(50);
  });
});

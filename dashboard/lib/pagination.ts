/**
 * Shared keyset-cursor helper for v1 list routes (#1151).
 *
 * A cursor is an opaque base64url string wrapping [sortKey, id] of the LAST
 * row of a page. The next page is `WHERE (sort_key, id) < ($1, $2)` against
 * an `ORDER BY sort_key DESC, id DESC` list. Sort keys that are timestamps
 * must be carried as full-precision text (`col::text`), not JS Dates, which
 * truncate pg microseconds and would skip/repeat rows.
 */
import { NextResponse } from 'next/server';

export type CursorSortKey = string | number | null;
export type CursorId = string | number;

export interface DecodedCursor {
  sortKey: CursorSortKey;
  id: CursorId;
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 500;
const MAX_CURSOR_CHARS = 512;

export function encodeCursor(sortKey: CursorSortKey, id: CursorId): string {
  return Buffer.from(JSON.stringify([sortKey, id]), 'utf8').toString('base64url');
}

/** Returns null for any malformed/tampered cursor (callers answer 400). */
export function decodeCursor(raw: string): DecodedCursor | null {
  if (!raw || raw.length > MAX_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(v) || v.length !== 2) return null;
    const [sortKey, id] = v;
    const keyOk = sortKey === null || typeof sortKey === 'string' || typeof sortKey === 'number';
    const idOk = typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
    return keyOk && idOk ? { sortKey, id } : null;
  } catch {
    return null;
  }
}

export function invalidCursorResponse(): NextResponse {
  return NextResponse.json(
    { success: false, error: 'Invalid cursor', code: 'INVALID_CURSOR' },
    { status: 400 },
  );
}

export function clampLimit(raw: string | null | undefined, def = DEFAULT_PAGE_LIMIT, max = MAX_PAGE_LIMIT): number {
  const n = parseInt(raw ?? '', 10);
  return Number.isFinite(n) ? Math.min(Math.max(1, n), max) : def;
}

/**
 * Trim a `limit + 1` fetch to a page. `keyOf` must return the same sort key
 * the SQL orders by (for the last row kept).
 */
export function buildPage<T>(
  rows: T[],
  limit: number,
  keyOf: (row: T) => { sortKey: CursorSortKey; id: CursorId },
): { items: T[]; hasMore: boolean; nextCursor: string | null } {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  const k = hasMore && last ? keyOf(last) : null;
  return { items, hasMore, nextCursor: k ? encodeCursor(k.sortKey, k.id) : null };
}

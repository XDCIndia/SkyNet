/**
 * Tests for lib/log-store.ts — Issue #700 (node log shipping + fleet log
 * search). Pure unit tests with an injected query function; no DB required.
 */

import { describe, it, expect } from 'vitest';
import {
  buildFleetLogSearch,
  escapeLikePattern,
  insertLogBatch,
  isMissingLogTable,
  logBatchSchema,
  searchFleetLogs,
  MAX_BATCH_ENTRIES,
  MAX_SEARCH_LIMIT,
  DEFAULT_SEARCH_LIMIT,
} from '@/lib/log-store';

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('logBatchSchema', () => {
  it('accepts a valid agent batch', () => {
    const parsed = logBatchSchema.safeParse({
      node_id: NODE_ID,
      timestamp: '2026-07-26T12:00:00Z',
      source: 'xdc.log',
      entries: [
        { ts: '2026-07-26T12:00:00Z', level: 'ERROR', line: 'Header broke chain ancestry' },
        { line: 'plain line without optional fields' },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects a non-UUID node_id', () => {
    const parsed = logBatchSchema.safeParse({
      node_id: 'not-a-uuid',
      timestamp: '2026-07-26T12:00:00Z',
      entries: [{ line: 'x' }],
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects an empty entries array', () => {
    const parsed = logBatchSchema.safeParse({
      node_id: NODE_ID,
      timestamp: '2026-07-26T12:00:00Z',
      entries: [],
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects more entries than the batch cap', () => {
    const parsed = logBatchSchema.safeParse({
      node_id: NODE_ID,
      timestamp: '2026-07-26T12:00:00Z',
      entries: Array.from({ length: MAX_BATCH_ENTRIES + 1 }, (_, i) => ({ line: `line ${i}` })),
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects an unknown level', () => {
    const parsed = logBatchSchema.safeParse({
      node_id: NODE_ID,
      timestamp: '2026-07-26T12:00:00Z',
      entries: [{ line: 'x', level: 'VERBOSE' }],
    });
    expect(parsed.success).toBe(false);
  });
});

describe('insertLogBatch', () => {
  it('builds a single multi-row INSERT with 5 params per entry', async () => {
    const calls: { text: string; params: unknown[] }[] = [];
    const queryFn = async (text: string, params?: unknown[]) => {
      calls.push({ text, params: params ?? [] });
      return { rows: [] };
    };

    const accepted = await insertLogBatch(queryFn, {
      node_id: NODE_ID,
      timestamp: '2026-07-26T12:00:00Z',
      source: 'xdc.log',
      entries: [
        { ts: '2026-07-26T11:59:58Z', level: 'WARN', line: 'one' },
        { line: 'two' },
      ],
    });

    expect(accepted).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toContain('INSERT INTO skynet.node_logs');
    expect(calls[0]!.text).toContain('logged_at');
    expect(calls[0]!.text).toContain('source');
    expect(calls[0]!.params).toEqual([
      NODE_ID, 'one', 'WARN', '2026-07-26T11:59:58Z', 'xdc.log',
      NODE_ID, 'two', 'INFO', null, 'xdc.log',
    ]);
  });
});

describe('escapeLikePattern', () => {
  it('escapes LIKE wildcards and backslashes', () => {
    expect(escapeLikePattern('100%')).toBe('100\\%');
    expect(escapeLikePattern('a_b')).toBe('a\\_b');
    expect(escapeLikePattern('a\\b')).toBe('a\\\\b');
    expect(escapeLikePattern('plain')).toBe('plain');
  });
});

describe('buildFleetLogSearch', () => {
  it('defaults to an unfiltered newest-first page', () => {
    const { text, params } = buildFleetLogSearch({});
    expect(text).not.toContain('WHERE');
    expect(text).toContain('ORDER BY l.collected_at DESC, l.id DESC');
    expect(params).toEqual([DEFAULT_SEARCH_LIMIT + 1]);
  });

  it('builds all filters with positional params in order', () => {
    const { text, params } = buildFleetLogSearch({
      q: 'invalid ancestor',
      level: 'ERROR',
      nodeId: NODE_ID,
      from: '2026-07-26T00:00:00Z',
      to: '2026-07-27T00:00:00Z',
      limit: 50,
    });
    expect(text).toContain("l.log_line ILIKE $1 ESCAPE '\\'");
    expect(text).toContain('l.level = $2');
    expect(text).toContain('l.node_id = $3');
    expect(text).toContain('l.collected_at >= $4::timestamptz');
    expect(text).toContain('l.collected_at <= $5::timestamptz');
    expect(params).toEqual([
      '%invalid ancestor%',
      'ERROR',
      NODE_ID,
      '2026-07-26T00:00:00Z',
      '2026-07-27T00:00:00Z',
      51,
    ]);
  });

  it('caps the limit and fetches one extra row for pagination', () => {
    const { params } = buildFleetLogSearch({ limit: MAX_SEARCH_LIMIT * 4 });
    expect(params[params.length - 1]).toBe(MAX_SEARCH_LIMIT + 1);
  });

  it('applies the keyset before-cursor as a row comparison', () => {
    const { text, params } = buildFleetLogSearch({
      before: '2026-07-26T12:00:00.000Z|1234',
    });
    expect(text).toContain('(l.collected_at, l.id) < ($1::timestamptz, $2::bigint)');
    expect(params[0]).toBe('2026-07-26T12:00:00.000Z');
    expect(params[1]).toBe('1234');
  });

  it('ignores a malformed before cursor rather than corrupting the query', () => {
    const { text, params } = buildFleetLogSearch({ before: 'garbage' });
    expect(text).not.toContain('WHERE');
    expect(params).toEqual([DEFAULT_SEARCH_LIMIT + 1]);
  });

  it('escapes LIKE wildcards in q', () => {
    const { params } = buildFleetLogSearch({ q: '100%_disk' });
    expect(params[0]).toBe('%100\\%\\_disk%');
  });
});

describe('searchFleetLogs', () => {
  const row = (id: number, collectedAt: string) => ({
    id,
    node_id: NODE_ID,
    node_name: 'node-1',
    level: 'INFO',
    log_line: `line ${id}`,
    source: 'xdc.log',
    logged_at: null,
    collected_at: collectedAt,
  });

  it('maps rows and reports no next page when under the limit', async () => {
    const queryFn = async () => [row(2, '2026-07-26T12:01:00Z')];
    const result = await searchFleetLogs(queryFn, { limit: 10 });
    expect(result.nextBefore).toBeNull();
    expect(result.logs).toHaveLength(1);
    expect(result.logs[0]).toMatchObject({
      id: '2',
      nodeId: NODE_ID,
      nodeName: 'node-1',
      level: 'INFO',
      line: 'line 2',
      source: 'xdc.log',
      loggedAt: null,
    });
  });

  it('emits a nextBefore cursor when the extra row exists', async () => {
    const rows = [
      row(3, '2026-07-26T12:03:00.000Z'),
      row(2, '2026-07-26T12:02:00.000Z'),
      row(1, '2026-07-26T12:01:00.000Z'), // the extra row
    ];
    const queryFn = async () => rows;
    const result = await searchFleetLogs(queryFn, { limit: 2 });
    expect(result.logs.map((l) => l.id)).toEqual(['3', '2']);
    expect(result.nextBefore).toBe('2026-07-26T12:02:00.000Z|2');
  });
});

describe('isMissingLogTable', () => {
  it('detects the Postgres undefined-table error', () => {
    expect(isMissingLogTable({ code: '42P01' })).toBe(true);
    expect(isMissingLogTable(new Error('relation "skynet.node_logs" does not exist'))).toBe(true);
    expect(isMissingLogTable({ code: '23503' })).toBe(false);
  });
});

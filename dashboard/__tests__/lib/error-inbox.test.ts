/**
 * Tests for the errors inbox lib (#692): message normalization, fingerprint
 * stability, ingest rollup semantics and RUM aggregation. DB-touching
 * functions are exercised with a stubbed query function — no live database.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  normalizeErrorMessage,
  firstAppFrame,
  urlToPath,
  computeFingerprint,
  titleFromMessage,
  percentile,
  ingestErrorEvent,
  ingestRumEvent,
  summarizeRum,
  listErrorGroups,
  setErrorGroupStatus,
  isTableMissingError,
} from '@/lib/error-inbox';

describe('normalizeErrorMessage', () => {
  it('strips volatile values so similar errors normalize identically', () => {
    const a = normalizeErrorMessage('RPC timeout after 5021ms on block 91234567');
    const b = normalizeErrorMessage('RPC timeout after 7310ms on block 91234599');
    expect(a).toBe(b);
    expect(a).toBe('rpc timeout after nms on block n');
  });

  it('masks hex addresses, hashes and UUIDs', () => {
    expect(normalizeErrorMessage('transfer to 0x1e0103ba7665d15328b3886927d4f0a85f8b2299 failed'))
      .toBe('transfer to 0x? failed');
    expect(normalizeErrorMessage('job 3fa85f64-5717-4562-b3fc-2c963f66afa6 aborted'))
      .toBe('job ? aborted');
  });

  it('masks quoted strings and collapses whitespace', () => {
    expect(normalizeErrorMessage(`cannot read  "foo bar"   of undefined`))
      .toBe('cannot read ? of undefined');
  });
});

describe('firstAppFrame', () => {
  const stack = [
    'TypeError: Cannot read properties of undefined',
    '    at fetchNodes (https://stats.xdc.org/_next/static/chunks/page-abc.js:12:34)',
    '    at async internal (node:internal/process:1:2)',
    '    at webpack (webpack://app/node_modules/react/index.js:5:6)',
  ].join('\n');

  it('returns the first app frame with the origin stripped', () => {
    expect(firstAppFrame(stack)).toBe('/_next/static/chunks/page-abc.js:12');
  });

  it('skips node internals and node_modules', () => {
    const onlyVendor = [
      'Error: boom',
      '    at x (node:internal/x:1:1)',
      '    at y (https://a.b/node_modules/lib/i.js:2:3)',
    ].join('\n');
    expect(firstAppFrame(onlyVendor)).toBeNull();
  });

  it('returns null for empty stacks', () => {
    expect(firstAppFrame(null)).toBeNull();
    expect(firstAppFrame('')).toBeNull();
  });
});

describe('urlToPath', () => {
  it('extracts the pathname from absolute URLs', () => {
    expect(urlToPath('https://stats.xdc.org/nodes/abc?tab=peers#top')).toBe('/nodes/abc');
  });
  it('passes through relative paths and handles junk', () => {
    expect(urlToPath('/fleet')).toBe('/fleet');
    expect(urlToPath(null)).toBe('');
  });
});

describe('computeFingerprint', () => {
  it('groups errors that differ only in volatile values', () => {
    const base = { message: 'RPC timeout after 5021ms', url: 'https://x.test/nodes' };
    const same = { message: 'RPC timeout after 9999ms', url: 'https://x.test/nodes' };
    expect(computeFingerprint(base)).toBe(computeFingerprint(same));
  });

  it('distinguishes different messages, levels and pages', () => {
    const a = computeFingerprint({ message: 'boom 1', url: 'https://x.test/a' });
    expect(a).not.toBe(computeFingerprint({ message: 'crash 1', url: 'https://x.test/a' }));
    expect(a).not.toBe(computeFingerprint({ message: 'boom 1', level: 'fatal', url: 'https://x.test/a' }));
    expect(a).not.toBe(computeFingerprint({ message: 'boom 1', url: 'https://x.test/b' }));
  });

  it('includes the top app stack frame when present', () => {
    const msg = { message: 'boom', url: 'https://x.test/a' };
    const withStack = computeFingerprint({
      ...msg,
      stack: 'Error: boom\n    at f (https://x.test/app/chunk.js:10:5)',
    });
    expect(withStack).not.toBe(computeFingerprint(msg));
    expect(withStack).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('titleFromMessage', () => {
  it('takes the first line and caps length', () => {
    expect(titleFromMessage('first line\nsecond line')).toBe('first line');
    expect(titleFromMessage('x'.repeat(500))).toHaveLength(300);
    expect(titleFromMessage('')).toBe('(no message)');
  });
});

describe('percentile', () => {
  it('uses nearest-rank on sorted input', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(values, 50)).toBe(5);
    expect(percentile(values, 75)).toBe(8);
    expect(percentile(values, 95)).toBe(10);
    expect(percentile(values, 100)).toBe(10);
  });
  it('handles empty and single-element input', () => {
    expect(percentile([], 75)).toBe(0);
    expect(percentile([42], 95)).toBe(42);
  });
});

describe('isTableMissingError', () => {
  it('recognizes Postgres undefined_table', () => {
    expect(isTableMissingError({ code: '42P01' })).toBe(true);
    expect(isTableMissingError(new Error('relation "skynet.error_groups" does not exist'))).toBe(true);
    expect(isTableMissingError(new Error('connection refused'))).toBe(false);
  });
});

/** Minimal pg stub capturing statements, keyed by a match on the SQL text. */
function stubQuery(handlers: Array<{ match: RegExp; rows: any[] }>) {
  const calls: Array<{ text: string; params: any[] }> = [];
  const queryFn = vi.fn(async (text: string, params?: any[]) => {
    calls.push({ text, params: params ?? [] });
    for (const h of handlers) {
      if (h.match.test(text)) return { rows: h.rows, rowCount: h.rows.length };
    }
    return { rows: [], rowCount: 0 };
  });
  return { queryFn: queryFn as any, calls };
}

describe('ingestErrorEvent', () => {
  it('upserts the group then inserts the event with the computed fingerprint', async () => {
    const { queryFn, calls } = stubQuery([
      { match: /INSERT INTO skynet\.error_groups/, rows: [{ id: 7 }] },
      { match: /INSERT INTO skynet\.error_events/, rows: [] },
    ]);

    const groupId = await ingestErrorEvent(
      { message: 'RPC timeout after 100ms', url: 'https://x.test/fleet', level: 'error' },
      queryFn
    );

    expect(groupId).toBe(7);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.text).toContain('ON CONFLICT (fingerprint) DO UPDATE');
    // regression semantics live in the upsert
    expect(calls[0]!.text).toContain("WHEN skynet.error_groups.status = 'resolved'");
    expect(calls[1]!.params[0]).toBe(7);
    expect(calls[1]!.params[1]).toMatch(/^[0-9a-f]{40}$/);
  });

  it('falls back to level=error for unknown levels', async () => {
    const { queryFn, calls } = stubQuery([
      { match: /INSERT INTO skynet\.error_groups/, rows: [{ id: 1 }] },
    ]);
    await ingestErrorEvent({ message: 'x', level: 'bogus' as any }, queryFn);
    expect(calls[0]!.params[4]).toBe('error');
  });

  it('returns null when the tables are missing (migration pending)', async () => {
    const queryFn = (async () => {
      const err: any = new Error('relation "skynet.error_groups" does not exist');
      err.code = '42P01';
      throw err;
    }) as any;
    expect(await ingestErrorEvent({ message: 'x' }, queryFn)).toBeNull();
  });
});

describe('listErrorGroups', () => {
  it('uses keyset predicate and returns next_cursor when more rows exist (#1151)', async () => {
    const rows = [1, 2, 3].map((id) => ({ id, cursor_key: `2026-01-0${id}T00:00:00.000001+00` }));
    const { queryFn, calls } = stubQuery([
      { match: /ORDER BY last_seen_at DESC, id DESC/, rows },
      { match: /COUNT/, rows: [{ total: '9' }] },
    ]);
    const res = await listErrorGroups({ limit: 2, after: { sortKey: '2026-02-01T00:00:00.5+00', id: '7' } }, queryFn);
    expect(res.groups.map((g) => g.id)).toEqual([1, 2]);
    expect((res.groups[0] as any).cursor_key).toBeUndefined();
    expect(res.nextCursor).toBeTruthy();
    expect(calls[0]!.text).toMatch(/\(last_seen_at, id\) < /);
    expect(calls[0]!.params.slice(-4)).toEqual(['2026-02-01T00:00:00.5+00', '7', 3, 0]);
  });

  it('filters by status and reports tableMissing on 42P01', async () => {
    const { queryFn, calls } = stubQuery([
      { match: /ORDER BY last_seen_at DESC/, rows: [{ id: 1 }] },
      { match: /COUNT/, rows: [{ total: '1' }] },
    ]);
    const res = await listErrorGroups({ status: 'open', limit: 10 }, queryFn);
    expect(res.groups).toHaveLength(1);
    expect(res.total).toBe(1);
    expect(res.tableMissing).toBe(false);
    expect(calls[0]!.params[0]).toBe('open');

    const missing = (async () => {
      const err: any = new Error('does not exist');
      err.code = '42P01';
      throw err;
    }) as any;
    const res2 = await listErrorGroups({}, missing);
    expect(res2).toEqual({ groups: [], total: 0, tableMissing: true, nextCursor: null });
  });
});

describe('setErrorGroupStatus', () => {
  it('updates status by fingerprint and returns the row', async () => {
    const { queryFn, calls } = stubQuery([
      { match: /UPDATE skynet\.error_groups/, rows: [{ id: 3, status: 'resolved' }] },
    ]);
    const row = await setErrorGroupStatus('a'.repeat(40), 'resolved', queryFn);
    expect(row?.status).toBe('resolved');
    expect(calls[0]!.params).toEqual(['a'.repeat(40), 'resolved']);
  });
});

describe('ingestRumEvent', () => {
  it('persists valid metrics and rejects unknown ones', async () => {
    const { queryFn, calls } = stubQuery([{ match: /INSERT INTO skynet\.rum_events/, rows: [] }]);
    expect(await ingestRumEvent({ metric: 'LCP', value: 1234.5, page: '/nodes' }, queryFn)).toBe(true);
    expect(calls[0]!.params.slice(0, 3)).toEqual(['/nodes', 'LCP', 1234.5]);

    expect(await ingestRumEvent({ metric: 'BOGUS' as any, value: 1, page: '/' }, queryFn)).toBe(false);
    expect(await ingestRumEvent({ metric: 'LCP', value: NaN, page: '/' }, queryFn)).toBe(false);
  });

  it('returns false instead of throwing when the table is missing', async () => {
    const missing = (async () => {
      const err: any = new Error('does not exist');
      err.code = '42P01';
      throw err;
    }) as any;
    expect(await ingestRumEvent({ metric: 'LCP', value: 1, page: '/' }, missing)).toBe(false);
  });
});

describe('summarizeRum', () => {
  it('aggregates per page + metric with percentiles and rating counts', async () => {
    const rows = [
      ...[1000, 2000, 3000].map((value) => ({ page: '/nodes', metric: 'LCP', value, rating: 'good' })),
      { page: '/nodes', metric: 'LCP', value: 9000, rating: 'poor' },
      { page: '/nodes', metric: 'CLS', value: 0.05, rating: 'good' },
    ];
    const { queryFn } = stubQuery([{ match: /FROM skynet\.rum_events/, rows }]);

    const { aggregates, tableMissing } = await summarizeRum(24, queryFn);
    expect(tableMissing).toBe(false);
    expect(aggregates).toHaveLength(2);

    const lcp = aggregates.find((a) => a.metric === 'LCP')!;
    expect(lcp.samples).toBe(4);
    expect(lcp.p50).toBe(2000);
    expect(lcp.p75).toBe(3000);
    expect(lcp.p95).toBe(9000);
    expect(lcp.good).toBe(3);
    expect(lcp.poor).toBe(1);
  });

  it('caps the window at 720 hours', async () => {
    const { queryFn, calls } = stubQuery([{ match: /FROM skynet\.rum_events/, rows: [] }]);
    await summarizeRum(99999, queryFn);
    expect(calls[0]!.params[0]).toBe('720');
  });
});

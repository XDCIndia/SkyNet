/**
 * Unit tests for the custom query builder + shareable saved views (#632).
 *
 * The pure surface (validateQueryDefinition / compileQueryDefinition) is
 * exercised directly; the DB-backed CRUD and runner use the global
 * vi.mock('@/lib/db', …) from lib/test-utils via mockQuery.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  compileQueryDefinition,
  createSavedQuery,
  deleteSavedQuery,
  getSavedQuery,
  getSharedQueryByToken,
  listSavedQueries,
  runQueryDefinition,
  setSavedQuerySharing,
  validateQueryDefinition,
  DATASETS,
  MAX_LIMIT,
  type QueryDefinition,
} from '@/lib/query-builder';
import { mockQuery } from '@/lib/test-utils';

const VALID_AGGREGATE: QueryDefinition = {
  dataset: 'node_metrics',
  dimensions: ['client_version'],
  measures: [
    { column: 'peer_count', aggregate: 'avg' },
    { column: '*', aggregate: 'count' },
  ],
  filters: [{ column: 'peer_count', op: 'gte', value: 10 }],
  timeRange: { last: '24h' },
  orderBy: { column: 'avg_peer_count', direction: 'desc' },
  limit: 50,
};

const VALID_RAW: QueryDefinition = {
  dataset: 'incidents',
  dimensions: ['type', 'severity', 'detected_at'],
  filters: [{ column: 'severity', op: 'in', value: ['critical', 'warning'] }],
  orderBy: { column: 'detected_at', direction: 'desc' },
};

beforeEach(() => {
  mockQuery.mockReset();
});

describe('validateQueryDefinition (#632)', () => {
  it('accepts a valid aggregate plan', () => {
    expect(validateQueryDefinition(VALID_AGGREGATE)).toEqual([]);
  });

  it('accepts a valid raw-rows plan (dimensions only)', () => {
    expect(validateQueryDefinition(VALID_RAW)).toEqual([]);
  });

  it('rejects non-object input', () => {
    expect(validateQueryDefinition('select * from nodes')).toEqual([
      'definition must be an object',
    ]);
    expect(validateQueryDefinition(null)).toEqual(['definition must be an object']);
  });

  it('rejects an unknown dataset and names the allowlist', () => {
    const errors = validateQueryDefinition({ dataset: 'api_keys', measures: [{ column: '*', aggregate: 'count' }] });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('dataset must be one of');
    for (const name of Object.keys(DATASETS)) expect(errors[0]).toContain(name);
  });

  it('rejects a plan with no dimensions and no measures', () => {
    const errors = validateQueryDefinition({ dataset: 'incidents' });
    expect(errors).toContain('definition needs at least one dimension or one measure');
  });

  it('rejects sum/avg on non-numeric columns', () => {
    const errors = validateQueryDefinition({
      dataset: 'incidents',
      measures: [{ column: 'severity', aggregate: 'avg' }],
    });
    expect(errors.some((e) => e.includes('avg requires a numeric column'))).toBe(true);
  });

  it('rejects "*" with anything but count', () => {
    const errors = validateQueryDefinition({
      dataset: 'node_metrics',
      measures: [{ column: '*', aggregate: 'max' }],
    });
    expect(errors.some((e) => e.includes('only valid with count'))).toBe(true);
  });

  it('rejects unknown columns in dimensions, measures, and filters', () => {
    const errors = validateQueryDefinition({
      dataset: 'node_metrics',
      dimensions: ['secret'],
      measures: [{ column: 'password', aggregate: 'count' }],
      filters: [{ column: 'api_key', op: 'eq', value: 'x' }],
    });
    expect(errors.some((e) => e.includes('unknown dimension column "secret"'))).toBe(true);
    expect(errors.some((e) => e.includes('unknown column "password"'))).toBe(true);
    expect(errors.some((e) => e.includes('unknown column "api_key"'))).toBe(true);
  });

  it('rejects type-mismatched filter values', () => {
    const errors = validateQueryDefinition({
      dataset: 'node_metrics',
      measures: [{ column: '*', aggregate: 'count' }],
      filters: [
        { column: 'peer_count', op: 'gt', value: 'lots' },
        { column: 'is_syncing', op: 'eq', value: 'yes' },
        { column: 'collected_at', op: 'gte', value: 'not-a-date' },
      ],
    });
    expect(errors.filter((e) => e.includes('value must be'))).toHaveLength(3);
  });

  it('rejects "in" with a non-array or empty array', () => {
    const errors = validateQueryDefinition({
      dataset: 'incidents',
      measures: [{ column: '*', aggregate: 'count' }],
      filters: [
        { column: 'severity', op: 'in', value: 'critical' },
        { column: 'severity', op: 'in', value: [] },
      ],
    });
    expect(errors.filter((e) => e.includes('"in" needs an array'))).toHaveLength(2);
  });

  it('rejects unknown timeRange presets and last+from combos', () => {
    const badPreset = validateQueryDefinition({
      dataset: 'incidents',
      measures: [{ column: '*', aggregate: 'count' }],
      timeRange: { last: '99y' as never },
    });
    expect(badPreset.some((e) => e.includes('timeRange.last must be one of'))).toBe(true);

    const combo = validateQueryDefinition({
      dataset: 'incidents',
      measures: [{ column: '*', aggregate: 'count' }],
      timeRange: { last: '7d', from: '2026-01-01T00:00:00Z' },
    });
    expect(combo.some((e) => e.includes('cannot be combined'))).toBe(true);
  });

  it('rejects orderBy on a non-output column and bad direction', () => {
    const errors = validateQueryDefinition({
      dataset: 'node_metrics',
      measures: [{ column: 'peer_count', aggregate: 'avg' }],
      orderBy: { column: 'peer_count', direction: 'sideways' as never },
    });
    expect(errors.some((e) => e.includes('orderBy.column must be an output column'))).toBe(true);
    expect(errors.some((e) => e.includes('orderBy.direction'))).toBe(true);
  });

  it('rejects out-of-range limits', () => {
    for (const limit of [0, -1, MAX_LIMIT + 1, 1.5, '100' as never]) {
      const errors = validateQueryDefinition({
        dataset: 'incidents',
        measures: [{ column: '*', aggregate: 'count' }],
        limit: limit as number,
      });
      expect(errors.some((e) => e.includes('limit must be an integer')), `limit=${String(limit)}`).toBe(true);
    }
  });
});

describe('compileQueryDefinition (#632)', () => {
  it('compiles an aggregate plan with GROUP BY, filter params, interval, and LIMIT', () => {
    const { text, params, columns } = compileQueryDefinition(VALID_AGGREGATE);
    expect(text).toBe(
      'SELECT "client_version", AVG("peer_count") AS "avg_peer_count", COUNT(*) AS "count" ' +
      'FROM skynet.node_metrics ' +
      'WHERE "peer_count" >= $1 AND "collected_at" >= NOW() - INTERVAL \'24 hours\' ' +
      'GROUP BY "client_version" ORDER BY "avg_peer_count" DESC LIMIT $2'
    );
    expect(params).toEqual([10, 50]);
    expect(columns).toEqual(['client_version', 'avg_peer_count', 'count']);
  });

  it('compiles a raw-rows plan without GROUP BY and binds "in" via ANY', () => {
    const { text, params, columns } = compileQueryDefinition(VALID_RAW);
    expect(text).toBe(
      'SELECT "type", "severity", "detected_at" FROM skynet.incidents ' +
      'WHERE "severity" = ANY($1) ORDER BY "detected_at" DESC LIMIT $2'
    );
    expect(params).toEqual([['critical', 'warning'], 100]);
    expect(columns).toEqual(['type', 'severity', 'detected_at']);
  });

  it('binds from/to time bounds as parameters', () => {
    const { text, params } = compileQueryDefinition({
      dataset: 'stats_blocks',
      measures: [{ column: 'gas_used', aggregate: 'sum' }],
      timeRange: { from: '2026-07-01T00:00:00Z', to: '2026-07-26T00:00:00Z' },
    });
    expect(text).toBe(
      'SELECT SUM("gas_used") AS "sum_gas_used" FROM skynet.stats_blocks ' +
      'WHERE "block_ts" >= $1 AND "block_ts" <= $2 LIMIT $3'
    );
    expect(params).toEqual(['2026-07-01T00:00:00Z', '2026-07-26T00:00:00Z', 100]);
  });

  it('never interpolates filter values into the SQL text', () => {
    const hostile = "'; DROP TABLE skynet.nodes; --";
    const { text, params } = compileQueryDefinition({
      dataset: 'incidents',
      measures: [{ column: '*', aggregate: 'count' }],
      filters: [{ column: 'severity', op: 'eq', value: hostile }],
    });
    expect(text).not.toContain(hostile);
    expect(params).toContain(hostile);
  });

  it('throws on an invalid plan instead of compiling', () => {
    expect(() =>
      compileQueryDefinition({ dataset: 'api_keys', measures: [{ column: '*', aggregate: 'count' }] })
    ).toThrow(/Invalid query definition/);
  });
});

describe('runQueryDefinition (#632)', () => {
  it('executes the compiled SQL and returns columns + rows', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ client_version: 'geth/v2', avg_peer_count: 42, count: 7 }] });
    const result = await runQueryDefinition(VALID_AGGREGATE);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.node_metrics');
    expect(params).toEqual([10, 50]);
    expect(result.columns).toEqual(['client_version', 'avg_peer_count', 'count']);
    expect(result.rows).toHaveLength(1);
  });

  it('rejects invalid plans without touching the database', async () => {
    await expect(
      runQueryDefinition({ dataset: 'nodes', measures: [{ column: '*', aggregate: 'count' }] })
    ).rejects.toThrow(/Invalid query definition/);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('saved views CRUD (#632)', () => {
  const ROW = {
    id: '11111111-2222-3333-4444-555555555555',
    name: 'Peers by client',
    description: null,
    definition: VALID_AGGREGATE,
    created_by: 'api-key',
    share_token: null,
    created_at: '2026-07-26T00:00:00Z',
    updated_at: '2026-07-26T00:00:00Z',
  };

  it('createSavedQuery inserts and maps the row', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [ROW] });
    const result = await createSavedQuery({ name: 'Peers by client', definition: VALID_AGGREGATE });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.savedQuery.id).toBe(ROW.id);
      expect(result.savedQuery.shareToken).toBeNull();
    }
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('INSERT INTO skynet.saved_queries');
    expect(params[0]).toBe('Peers by client');
    expect(JSON.parse(params[2] as string)).toEqual(VALID_AGGREGATE);
  });

  it('createSavedQuery mints a 32-char share token when shared', async () => {
    mockQuery.mockImplementationOnce(async (_sql: string, params: unknown[]) => ({
      rows: [{ ...ROW, share_token: params[4] }],
    }));
    const result = await createSavedQuery({ name: 'x', definition: VALID_AGGREGATE, shared: true });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.savedQuery.shareToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    }
  });

  it('createSavedQuery maps unique violations to duplicate_name', async () => {
    mockQuery.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: '23505' }));
    const result = await createSavedQuery({ name: 'Peers by client', definition: VALID_AGGREGATE });
    expect(result).toEqual({ ok: false, reason: 'duplicate_name' });
  });

  it('listSavedQueries orders by updated_at DESC with a bounded limit', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [ROW] });
    const items = await listSavedQueries();
    expect(items).toHaveLength(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/ORDER BY updated_at DESC/);
    expect(params).toEqual([200]);
  });

  it('getSavedQuery and deleteSavedQuery reject malformed ids without SQL', async () => {
    expect(await getSavedQuery('1; DROP TABLE skynet.saved_queries')).toBeNull();
    expect(await deleteSavedQuery('not-a-uuid')).toBe(false);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('setSavedQuerySharing(false) clears the token, revoking the public link', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ ...ROW, share_token: 'A'.repeat(32) }] }); // getSavedQuery
    mockQuery.mockResolvedValueOnce({ rows: [ROW] }); // UPDATE … RETURNING
    const updated = await setSavedQuerySharing(ROW.id, false);
    expect(updated?.shareToken).toBeNull();
    const [sql, params] = mockQuery.mock.calls[1];
    expect(sql).toContain('UPDATE skynet.saved_queries');
    expect(params).toEqual([ROW.id, null]);
  });

  it('setSavedQuerySharing(true) keeps an existing token', async () => {
    const token = 'B'.repeat(32);
    mockQuery.mockResolvedValueOnce({ rows: [{ ...ROW, share_token: token }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ ...ROW, share_token: token }] });
    const updated = await setSavedQuerySharing(ROW.id, true);
    expect(updated?.shareToken).toBe(token);
  });

  it('getSharedQueryByToken rejects malformed tokens without SQL', async () => {
    expect(await getSharedQueryByToken('short')).toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('getSharedQueryByToken looks up well-formed tokens', async () => {
    const token = 'C'.repeat(32);
    mockQuery.mockResolvedValueOnce({ rows: [{ ...ROW, share_token: token }] });
    const found = await getSharedQueryByToken(token);
    expect(found?.shareToken).toBe(token);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('WHERE share_token = $1');
    expect(params).toEqual([token]);
  });
});

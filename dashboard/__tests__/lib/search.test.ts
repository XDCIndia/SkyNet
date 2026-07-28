/**
 * Unit tests for lib/search.ts — global entity search helpers (#374, ADR-007).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  clampSearchLimit,
  escapeLikeTerm,
  normalizeSearchQuery,
  filterNodeResult,
  searchNodes,
  searchValidators,
  searchAddresses,
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  MAX_QUERY_LENGTH,
  type NodeSearchResult,
} from '@/lib/search';
import { mockQuery } from '@/lib/test-utils';

describe('clampSearchLimit', () => {
  it('returns the default when raw is null/undefined/empty', () => {
    expect(clampSearchLimit(null)).toBe(DEFAULT_SEARCH_LIMIT);
    expect(clampSearchLimit(undefined)).toBe(DEFAULT_SEARCH_LIMIT);
    expect(clampSearchLimit('')).toBe(DEFAULT_SEARCH_LIMIT);
  });

  it('returns the default for non-numeric input instead of NaN (the ?limit=abc defect)', () => {
    expect(clampSearchLimit('abc')).toBe(DEFAULT_SEARCH_LIMIT);
    expect(Number.isNaN(clampSearchLimit('abc'))).toBe(false);
  });

  it('returns the default for zero or negative input', () => {
    expect(clampSearchLimit('-5')).toBe(DEFAULT_SEARCH_LIMIT);
    expect(clampSearchLimit('0')).toBe(DEFAULT_SEARCH_LIMIT);
    expect(clampSearchLimit('-1')).toBe(DEFAULT_SEARCH_LIMIT);
  });

  it('clamps values above the maximum', () => {
    expect(clampSearchLimit('999')).toBe(MAX_SEARCH_LIMIT);
    expect(clampSearchLimit('21')).toBe(MAX_SEARCH_LIMIT);
  });

  it('passes through valid in-range values', () => {
    expect(clampSearchLimit('10')).toBe(10);
    expect(clampSearchLimit('1')).toBe(1);
    expect(clampSearchLimit(String(MAX_SEARCH_LIMIT))).toBe(MAX_SEARCH_LIMIT);
  });

  it('truncates floats and ignores trailing garbage the same way parseInt does', () => {
    expect(clampSearchLimit('7.9')).toBe(7);
    expect(clampSearchLimit('3abc')).toBe(3);
  });
});

describe('escapeLikeTerm', () => {
  it('escapes %, _ and backslash so they match literally', () => {
    expect(escapeLikeTerm('50%')).toBe('50\\%');
    expect(escapeLikeTerm('a_b')).toBe('a\\_b');
    expect(escapeLikeTerm('a\\b')).toBe('a\\\\b');
  });

  it('leaves ordinary text untouched', () => {
    expect(escapeLikeTerm('mynode')).toBe('mynode');
  });
});

describe('normalizeSearchQuery', () => {
  it('returns empty string for null/undefined/whitespace-only', () => {
    expect(normalizeSearchQuery(null)).toBe('');
    expect(normalizeSearchQuery(undefined)).toBe('');
    expect(normalizeSearchQuery('   ')).toBe('');
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeSearchQuery('  mynode  ')).toBe('mynode');
  });

  it('caps length at MAX_QUERY_LENGTH', () => {
    const long = 'a'.repeat(500);
    const result = normalizeSearchQuery(long);
    expect(result.length).toBe(MAX_QUERY_LENGTH);
  });
});

describe('filterNodeResult — anonymous vs authenticated (mirrors app/api/v1/nodes filterPublicFields)', () => {
  const node: NodeSearchResult = {
    id: 'node-1',
    name: 'my-node',
    role: 'fullnode',
    status: 'healthy',
    network: 'mainnet',
    chainId: 50,
    clientType: 'geth',
    blockHeight: 100,
    isActive: true,
    lastHeartbeat: '2026-07-28T00:00:00Z',
    nodeIp: '203.0.113.7',
    host: 'node1.example.com',
  };

  it('strips nodeIp and host for unauthenticated callers', () => {
    const result = filterNodeResult(node, false);
    expect(result).not.toHaveProperty('nodeIp');
    expect(result).not.toHaveProperty('host');
    expect(result.name).toBe('my-node');
  });

  it('keeps nodeIp and host for authenticated callers', () => {
    const result = filterNodeResult(node, true);
    expect(result.nodeIp).toBe('203.0.113.7');
    expect(result.host).toBe('node1.example.com');
  });
});

describe('searchNodes — parameter binding', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('binds the search term and limit as parameters, never string-interpolated', async () => {
    await searchNodes("'; DROP TABLE nodes; --", 5);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain('DROP TABLE');
    expect(sql).toContain('$1');
    expect(sql).toContain('$2');
    expect(params[1]).toBe(5);
    // The escaped term is a bound value, not concatenated into the SQL text.
    expect(String(params[0])).toContain('drop table');
  });

  it('passes the clamped limit through to the LIMIT parameter', async () => {
    await searchNodes('node', 3);
    const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(params[1]).toBe(3);
  });
});

describe('searchValidators — parameter binding', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('binds the search term and limit as parameters, never string-interpolated', async () => {
    await searchValidators("' OR '1'='1", 5);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain("' OR '1'='1");
    expect(sql).toContain('$1');
    expect(sql).toContain('$2');
    expect(params[1]).toBe(5);
  });

  it('maps rows to camelCase and derives xdcAddress', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          address: '0xabc0000000000000000000000000000000dead',
          status: 'active',
          owner: '0xowner',
          stake_xdc: '1000.00',
          voter_count: 3,
          ethstats_name: 'test-validator',
          epoch: 42,
          collected_at: '2026-07-28T00:00:00Z',
        },
      ],
    });
    const results = await searchValidators('test', 5);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      address: '0xabc0000000000000000000000000000000dead',
      xdcAddress: 'xdcabc0000000000000000000000000000000dead',
      status: 'active',
      stakeXdc: '1000.00',
      ethstatsName: 'test-validator',
    });
  });
});

describe('searchAddresses — curated label registry (no DB round trip)', () => {
  it('finds the well-known burn address label', () => {
    const results = searchAddresses('burn', 5);
    expect(results.length).toBeGreaterThan(0);
    expect(results.some((r) => r.category === 'system')).toBe(true);
  });

  it('returns an empty array for a term matching nothing', () => {
    const results = searchAddresses('zzzz-no-such-label-zzzz', 5);
    expect(results).toEqual([]);
  });

  it('respects the limit', () => {
    const results = searchAddresses('masternode', 2);
    expect(results.length).toBeLessThanOrEqual(2);
  });
});

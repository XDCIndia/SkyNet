/**
 * Unit tests for the issues sort-clause builder (#102 deliverable 1).
 *
 * The route (app/api/v1/issues/route.ts) only validates sortBy/sortOrder via
 * zod and delegates the actual ORDER BY text to buildIssuesOrderClause — this
 * tests that mapping directly rather than through a full DB-mocked route
 * test, since the interesting logic (severity has no natural column order)
 * lives here.
 */

import { describe, it, expect } from 'vitest';
import {
  buildIssuesOrderClause,
  ISSUE_SORT_BY_VALUES,
  ISSUE_SORT_ORDER_VALUES,
  DEFAULT_ISSUE_SORT_BY,
  DEFAULT_ISSUE_SORT_ORDER,
} from '@/lib/issues-query';

describe('buildIssuesOrderClause', () => {
  it('defaults to last_seen descending, matching pre-#102 behavior', () => {
    expect(DEFAULT_ISSUE_SORT_BY).toBe('last_seen');
    expect(DEFAULT_ISSUE_SORT_ORDER).toBe('desc');
    expect(buildIssuesOrderClause()).toBe('ORDER BY i.last_seen DESC NULLS LAST, i.id DESC');
  });

  it('exposes exactly the five documented sort keys', () => {
    expect([...ISSUE_SORT_BY_VALUES].sort()).toEqual(
      ['first_seen', 'last_seen', 'node', 'severity', 'status'].sort()
    );
    expect([...ISSUE_SORT_ORDER_VALUES].sort()).toEqual(['asc', 'desc']);
  });

  it('orders by first_seen ascending', () => {
    expect(buildIssuesOrderClause('first_seen', 'asc')).toBe(
      'ORDER BY i.first_seen ASC NULLS LAST, i.id DESC'
    );
  });

  it('orders by node name', () => {
    expect(buildIssuesOrderClause('node', 'asc')).toBe(
      'ORDER BY i.node_name ASC NULLS LAST, i.id DESC'
    );
    expect(buildIssuesOrderClause('node', 'desc')).toBe(
      'ORDER BY i.node_name DESC NULLS LAST, i.id DESC'
    );
  });

  it('orders by status', () => {
    expect(buildIssuesOrderClause('status', 'asc')).toBe(
      'ORDER BY i.status ASC NULLS LAST, i.id DESC'
    );
  });

  it('ranks severity by urgency, not alphabetically', () => {
    const clause = buildIssuesOrderClause('severity', 'asc');
    // Alphabetical order would be critical, high, info, low, medium — wrong.
    // The CASE ranking must put critical=1 .. info=5 so ascending means
    // "most severe first".
    expect(clause).toContain("WHEN 'critical' THEN 1");
    expect(clause).toContain("WHEN 'high' THEN 2");
    expect(clause).toContain("WHEN 'medium' THEN 3");
    expect(clause).toContain("WHEN 'low' THEN 4");
    expect(clause).toContain("WHEN 'info' THEN 5");
    expect(clause.trim().endsWith('ASC NULLS LAST, i.id DESC')).toBe(true);
  });

  it('reverses severity ranking on desc (least severe first)', () => {
    const asc = buildIssuesOrderClause('severity', 'asc');
    const desc = buildIssuesOrderClause('severity', 'desc');
    // Same CASE expression, only the direction differs.
    expect(desc.replace('DESC NULLS LAST', 'ASC NULLS LAST')).toBe(asc);
  });

  it('always appends a deterministic id tiebreaker', () => {
    for (const sortBy of ISSUE_SORT_BY_VALUES) {
      for (const sortOrder of ISSUE_SORT_ORDER_VALUES) {
        expect(buildIssuesOrderClause(sortBy, sortOrder)).toMatch(/i\.id DESC$/);
      }
    }
  });

  it('falls back to the default sort for an unrecognized sortBy', () => {
    // @ts-expect-error — exercising the runtime guard for a bad value that
    // could reach here if zod validation were ever bypassed.
    expect(buildIssuesOrderClause('bogus', 'desc')).toBe(buildIssuesOrderClause('last_seen', 'desc'));
  });
});

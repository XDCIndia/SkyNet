/**
 * Sort-clause builder for GET /api/v1/issues (#102 deliverable 1).
 *
 * Kept as a small, pure, unit-testable module rather than inlined SQL string
 * building in the route so the ordering rules (in particular the severity
 * rank, which isn't a plain column sort) can be tested directly.
 *
 * `sortBy`/`sortOrder` are validated against a fixed zod enum before this
 * module ever sees them, so building the ORDER BY clause via a whitelist
 * lookup (rather than parameter binding, which Postgres doesn't support for
 * column/expression names) is safe — there is no way for a caller-controlled
 * string to reach the SQL text.
 */

export type IssueSortBy = 'severity' | 'node' | 'status' | 'first_seen' | 'last_seen';
export type IssueSortOrder = 'asc' | 'desc';

export const ISSUE_SORT_BY_VALUES = [
  'severity',
  'node',
  'status',
  'first_seen',
  'last_seen',
] as const satisfies readonly IssueSortBy[];

export const ISSUE_SORT_ORDER_VALUES = ['asc', 'desc'] as const satisfies readonly IssueSortOrder[];

export const DEFAULT_ISSUE_SORT_BY: IssueSortBy = 'last_seen';
export const DEFAULT_ISSUE_SORT_ORDER: IssueSortOrder = 'desc';

/**
 * Severity has no natural alphabetical order (critical/high/medium/low/info
 * isn't sorted by string comparison), so it's ranked explicitly. Ascending
 * order puts the most severe issues first (critical=1 .. info=5); descending
 * reverses that.
 */
const SEVERITY_RANK_EXPR = `CASE i.severity
    WHEN 'critical' THEN 1
    WHEN 'high' THEN 2
    WHEN 'medium' THEN 3
    WHEN 'low' THEN 4
    WHEN 'info' THEN 5
    ELSE 6
  END`;

const SORT_EXPRESSIONS: Record<IssueSortBy, string> = {
  severity: SEVERITY_RANK_EXPR,
  node: 'i.node_name',
  status: 'i.status',
  first_seen: 'i.first_seen',
  last_seen: 'i.last_seen',
};

/**
 * Builds a complete `ORDER BY ...` clause for the issues list query.
 * Always appends `i.id DESC` as a tiebreaker so pagination/ordering is
 * deterministic when the primary sort key has duplicate values.
 */
export function buildIssuesOrderClause(
  sortBy: IssueSortBy = DEFAULT_ISSUE_SORT_BY,
  sortOrder: IssueSortOrder = DEFAULT_ISSUE_SORT_ORDER
): string {
  const expr = SORT_EXPRESSIONS[sortBy] ?? SORT_EXPRESSIONS[DEFAULT_ISSUE_SORT_BY];
  const dir = sortOrder === 'asc' ? 'ASC' : 'DESC';
  return `ORDER BY ${expr} ${dir} NULLS LAST, i.id DESC`;
}

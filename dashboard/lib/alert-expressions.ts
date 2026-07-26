/**
 * XDC SkyNet — Composite alert expressions (Issue #640)
 *
 * Boolean (AND/OR/NOT) monitors for the canonical alert engine. A rule with
 * condition_type 'composite' stores an expression tree in
 * alert_rules.expression (JSONB); the engine evaluates it per node against
 * the latest metric sample and, when group_by is set, aggregates breaching
 * nodes into per-group alerts (e.g. "3 nodes tagged eu are offline AND low
 * on peers").
 *
 * This module is intentionally dependency-free (no db/engine imports) so the
 * API route can validate expressions without pulling in the engine.
 *
 * Expression grammar (JSON):
 *   leaf:  { "type": "<sample-based condition>", "threshold": <number> }
 *   and:   { "op": "and", "conditions": [<expr>, ...] }
 *   or:    { "op": "or",  "conditions": [<expr>, ...] }
 *   not:   { "op": "not", "condition": <expr> }
 *
 * Leaves are limited to the sample-based condition types — set-based,
 * SQL-evaluated conditions (sync_stall, block_divergence) cannot be combined
 * per-node and stay top-level rule types.
 */

/** Leaf condition types usable inside a composite expression. */
export const COMPOSITE_LEAF_CONDITIONS = [
  'node_offline',
  'peer_count',
  'disk_usage',
  'cpu_usage',
  'memory_usage',
  'sync_behind',
] as const;

export type CompositeLeafCondition = (typeof COMPOSITE_LEAF_CONDITIONS)[number];

export type CompositeExpression =
  | { op: 'and' | 'or'; conditions: CompositeExpression[] }
  | { op: 'not'; condition: CompositeExpression }
  | { type: CompositeLeafCondition; threshold: number };

/** Node attributes a composite rule may group breaching nodes by. */
export const COMPOSITE_GROUP_BY_KEYS = [
  'tag',
  'role',
  'location_country',
  'network',
  'client_type',
] as const;

export type CompositeGroupByKey = (typeof COMPOSITE_GROUP_BY_KEYS)[number];

/** Safety limits — expressions come from API input, so cap tree size. */
const MAX_DEPTH = 8;
const MAX_LEAVES = 32;

export interface ExpressionValidation {
  valid: boolean;
  error?: string;
}

/**
 * Validate an unknown value as a composite expression tree.
 * Returns { valid: true } or { valid: false, error } with a human-readable
 * reason (surfaced as the API 400/500 message).
 */
export function validateCompositeExpression(input: unknown): ExpressionValidation {
  let leaves = 0;

  const walk = (node: unknown, depth: number, path: string): string | null => {
    if (depth > MAX_DEPTH) return `${path}: expression nested deeper than ${MAX_DEPTH} levels`;
    if (node == null || typeof node !== 'object' || Array.isArray(node)) {
      return `${path}: must be an expression object`;
    }
    const expr = node as Record<string, unknown>;

    if (expr.op !== undefined) {
      if (expr.op === 'not') {
        if (expr.condition === undefined) return `${path}: "not" requires a "condition"`;
        return walk(expr.condition, depth + 1, `${path}.not`);
      }
      if (expr.op === 'and' || expr.op === 'or') {
        if (!Array.isArray(expr.conditions) || expr.conditions.length === 0) {
          return `${path}: "${expr.op}" requires a non-empty "conditions" array`;
        }
        for (let i = 0; i < expr.conditions.length; i++) {
          const err = walk(expr.conditions[i], depth + 1, `${path}.${expr.op}[${i}]`);
          if (err) return err;
        }
        return null;
      }
      return `${path}: unknown op "${String(expr.op)}" (expected and/or/not)`;
    }

    // leaf
    leaves++;
    if (leaves > MAX_LEAVES) return `${path}: more than ${MAX_LEAVES} leaf conditions`;
    if (!COMPOSITE_LEAF_CONDITIONS.includes(expr.type as CompositeLeafCondition)) {
      return `${path}: leaf type must be one of ${COMPOSITE_LEAF_CONDITIONS.join(', ')}`;
    }
    const threshold = Number(expr.threshold);
    if (!Number.isFinite(threshold)) return `${path}: leaf threshold must be a finite number`;
    return null;
  };

  const error = walk(input, 1, 'expression');
  return error ? { valid: false, error } : { valid: true };
}

/** True when any leaf reasons about metrics (vs heartbeats only). */
export function expressionRequiresMetrics(expr: CompositeExpression): boolean {
  if ('op' in expr) {
    if (expr.op === 'not') return expressionRequiresMetrics(expr.condition);
    return expr.conditions.some(expressionRequiresMetrics);
  }
  return expr.type !== 'node_offline';
}

const LEAF_COMPARATORS: Record<CompositeLeafCondition, string> = {
  node_offline: 'offline for >',
  peer_count: '<',
  disk_usage: '>',
  cpu_usage: '>',
  memory_usage: '>',
  sync_behind: 'blocks behind >',
};

/** Human-readable one-liner for an expression (used in alert messages). */
export function describeCompositeExpression(expr: CompositeExpression): string {
  if ('op' in expr) {
    if (expr.op === 'not') return `NOT (${describeCompositeExpression(expr.condition)})`;
    const joiner = expr.op === 'and' ? ' AND ' : ' OR ';
    return expr.conditions.map(describeCompositeExpression).join(joiner);
  }
  const unit = expr.type === 'node_offline' ? ' min' : '';
  return `${expr.type} ${LEAF_COMPARATORS[expr.type]} ${expr.threshold}${unit}`;
}

/** Minimal node shape needed to compute group_by keys. */
export interface GroupableNode {
  tags?: string[] | null;
  role?: string | null;
  locationCountry?: string | null;
  network?: string | null;
  clientType?: string | null;
}

/**
 * #640 group_by — the set of group keys a node belongs to. A node with
 * tags ['eu', 'validator'] joins both 'tag:eu' and 'tag:validator'; scalar
 * attributes contribute at most one key each. Nodes missing an attribute
 * simply do not join that group.
 */
export function computeGroupKeys(
  node: GroupableNode,
  groupBy: readonly string[]
): string[] {
  const keys: string[] = [];
  for (const key of groupBy) {
    switch (key) {
      case 'tag':
        for (const tag of node.tags ?? []) keys.push(`tag:${tag}`);
        break;
      case 'role':
        if (node.role) keys.push(`role:${node.role}`);
        break;
      case 'location_country':
        if (node.locationCountry) keys.push(`country:${node.locationCountry}`);
        break;
      case 'network':
        if (node.network) keys.push(`network:${node.network}`);
        break;
      case 'client_type':
        if (node.clientType) keys.push(`client:${node.clientType}`);
        break;
      default:
        break; // unknown keys are rejected at the API layer; ignore defensively
    }
  }
  return keys;
}

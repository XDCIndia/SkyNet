/**
 * lib/query-builder.ts — custom query builder + shareable saved views
 * (issue #632, Dune-style).
 *
 * Users compose a structured query plan (dataset + dimensions/measures/
 * filters/timeRange/order/limit) instead of writing SQL. The plan is
 * compiled here into parameterised SQL over a fixed allowlist of datasets
 * and columns — no identifier or keyword ever comes from user input, so the
 * builder cannot be turned into SQL injection or used to reach tables
 * outside the allowlist. Values are always bound parameters.
 *
 * Saved views are stored in skynet.saved_queries (migration 209). A view
 * with a non-NULL share_token is publicly readable (results only, never the
 * creator's identity) via GET /api/v1/shared-queries/<token> — the token is
 * a 192-bit base64url capability, same scheme as share-links.ts (#500).
 *
 * Two query shapes are supported:
 *   - raw rows:        dimensions only  → SELECT dim1, dim2, …
 *   - aggregates:      measures ± dims  → SELECT dims, AGG(col)… GROUP BY dims
 */

import { query } from '@/lib/db';
import { generateShareToken, isValidShareTokenFormat } from './share-links';
import { NODE_METRICS_TABLE } from '@/lib/db/queries/node-metrics-internal';

// ─────────────────────────────────────────────────────────────
// Dataset registry (allowlist)
// ─────────────────────────────────────────────────────────────

export type ColumnType = 'number' | 'string' | 'boolean' | 'timestamp';

export interface DatasetDef {
  /** Fully-qualified, server-controlled table name. */
  table: string;
  /** Column timeRange presets and from/to bounds apply to. */
  timeColumn: string;
  columns: Record<string, ColumnType>;
}

export const DATASETS: Record<string, DatasetDef> = {
  node_metrics: {
    table: NODE_METRICS_TABLE,
    timeColumn: 'collected_at',
    columns: {
      block_height: 'number',
      sync_percent: 'number',
      peer_count: 'number',
      cpu_percent: 'number',
      memory_percent: 'number',
      disk_percent: 'number',
      tx_pool_pending: 'number',
      gas_price: 'number',
      tps: 'number',
      rpc_latency_ms: 'number',
      gas_used: 'number',
      tx_count: 'number',
      is_syncing: 'boolean',
      client_version: 'string',
      collected_at: 'timestamp',
    },
  },
  network_health: {
    table: 'skynet.network_health',
    timeColumn: 'collected_at',
    columns: {
      health_score: 'number',
      total_nodes: 'number',
      healthy_nodes: 'number',
      degraded_nodes: 'number',
      offline_nodes: 'number',
      total_peers: 'number',
      avg_block_height: 'number',
      max_block_height: 'number',
      nakamoto_coefficient: 'number',
      avg_sync_percent: 'number',
      avg_rpc_latency_ms: 'number',
      collected_at: 'timestamp',
    },
  },
  incidents: {
    table: 'skynet.incidents',
    timeColumn: 'detected_at',
    columns: {
      type: 'string',
      severity: 'string',
      status: 'string',
      title: 'string',
      auto_detected: 'boolean',
      detected_at: 'timestamp',
      resolved_at: 'timestamp',
    },
  },
  stats_blocks: {
    table: 'skynet.stats_blocks',
    timeColumn: 'block_ts',
    columns: {
      chain_id: 'number',
      number: 'number',
      miner: 'string',
      tx_count: 'number',
      gas_used: 'number',
      gas_limit: 'number',
      block_ts: 'timestamp',
      first_seen_at: 'timestamp',
    },
  },
  masternode_snapshots: {
    table: 'skynet.masternode_snapshots',
    timeColumn: 'collected_at',
    columns: {
      address: 'string',
      status: 'string',
      stake_xdc: 'number',
      voter_count: 'number',
      epoch: 'number',
      block_number: 'number',
      collected_at: 'timestamp',
    },
  },
};

// ─────────────────────────────────────────────────────────────
// Query plan model
// ─────────────────────────────────────────────────────────────

export type AggregateFn = 'count' | 'sum' | 'avg' | 'min' | 'max';
export type FilterOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in';

export const AGGREGATE_FNS: readonly AggregateFn[] = ['count', 'sum', 'avg', 'min', 'max'];
export const FILTER_OPS: readonly FilterOp[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in'];

/** Allowed `timeRange.last` presets → server-side interval literals. */
export const TIME_RANGE_INTERVALS = {
  '1h': '1 hour',
  '6h': '6 hours',
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
} as const;
export type TimeRangePreset = keyof typeof TIME_RANGE_INTERVALS;

export interface QueryMeasure {
  /** Allowlisted column name, or '*' (count only). */
  column: string;
  aggregate: AggregateFn;
}

export interface QueryFilter {
  column: string;
  op: FilterOp;
  value: unknown;
}

export interface QueryTimeRange {
  last?: TimeRangePreset;
  /** ISO-8601 timestamps; mutually exclusive with `last`. */
  from?: string;
  to?: string;
}

export interface QueryDefinition {
  dataset: string;
  /** Plain output columns (raw rows) / GROUP BY keys (with measures). */
  dimensions?: string[];
  measures?: QueryMeasure[];
  filters?: QueryFilter[];
  timeRange?: QueryTimeRange;
  orderBy?: { column: string; direction: 'asc' | 'desc' };
  limit?: number;
}

export interface CompiledQuery {
  text: string;
  params: unknown[];
  /** Output column names in SELECT order. */
  columns: string[];
}

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 1000;
const MAX_DIMENSIONS = 5;
const MAX_MEASURES = 10;
const MAX_FILTERS = 20;
const MAX_IN_VALUES = 50;

// ─────────────────────────────────────────────────────────────
// Validation
// ─────────────────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidDateString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && !Number.isNaN(Date.parse(v));
}

function checkScalarType(value: unknown, type: ColumnType): boolean {
  switch (type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'timestamp':
      return isValidDateString(value);
  }
}

/** Output alias for a measure, e.g. avg(peer_count) → "avg_peer_count". */
function measureAlias(m: QueryMeasure): string {
  return m.aggregate === 'count' && m.column === '*' ? 'count' : `${m.aggregate}_${m.column}`;
}

/** Output column names in SELECT order — the valid orderBy targets. */
export function outputColumns(def: QueryDefinition): string[] {
  return [...(def.dimensions ?? []), ...(def.measures ?? []).map(measureAlias)];
}

/**
 * Validate a query plan arriving from a JSON body or JSONB column.
 * Returns a list of human-readable problems; empty = valid.
 */
export function validateQueryDefinition(input: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(input)) return ['definition must be an object'];

  const dataset = typeof input.dataset === 'string' ? DATASETS[input.dataset] : undefined;
  if (!dataset) {
    return [
      `dataset must be one of: ${Object.keys(DATASETS).join(', ')}`,
    ];
  }

  const dimensions = input.dimensions ?? [];
  if (!Array.isArray(dimensions) || dimensions.some((d) => typeof d !== 'string')) {
    errors.push('dimensions must be an array of column names');
  } else {
    if (dimensions.length > MAX_DIMENSIONS) {
      errors.push(`dimensions: at most ${MAX_DIMENSIONS} allowed`);
    }
    for (const d of dimensions as string[]) {
      if (!(d in dataset.columns)) errors.push(`unknown dimension column "${d}" for dataset ${input.dataset}`);
    }
  }

  const measures = input.measures ?? [];
  if (!Array.isArray(measures)) {
    errors.push('measures must be an array');
  } else {
    if (measures.length > MAX_MEASURES) {
      errors.push(`measures: at most ${MAX_MEASURES} allowed`);
    }
    for (const [i, raw] of measures.entries()) {
      if (!isPlainObject(raw)) {
        errors.push(`measures[${i}] must be an object`);
        continue;
      }
      const m = raw as unknown as QueryMeasure;
      if (typeof m.column !== 'string' || (m.column !== '*' && !(m.column in dataset.columns))) {
        errors.push(`measures[${i}]: unknown column "${String(m.column)}" for dataset ${input.dataset}`);
        continue;
      }
      if (!AGGREGATE_FNS.includes(m.aggregate)) {
        errors.push(`measures[${i}]: aggregate must be one of: ${AGGREGATE_FNS.join(', ')}`);
        continue;
      }
      if (m.column === '*' && m.aggregate !== 'count') {
        errors.push(`measures[${i}]: column "*" is only valid with count`);
      }
      if (
        (m.aggregate === 'sum' || m.aggregate === 'avg') &&
        m.column !== '*' &&
        dataset.columns[m.column] !== 'number'
      ) {
        errors.push(`measures[${i}]: ${m.aggregate} requires a numeric column ("${m.column}" is ${dataset.columns[m.column]})`);
      }
    }
  }

  if (
    (Array.isArray(dimensions) ? dimensions.length : 0) === 0 &&
    (Array.isArray(measures) ? measures.length : 0) === 0
  ) {
    errors.push('definition needs at least one dimension or one measure');
  }

  const filters = input.filters ?? [];
  if (!Array.isArray(filters)) {
    errors.push('filters must be an array');
  } else {
    if (filters.length > MAX_FILTERS) {
      errors.push(`filters: at most ${MAX_FILTERS} allowed`);
    }
    for (const [i, raw] of filters.entries()) {
      if (!isPlainObject(raw)) {
        errors.push(`filters[${i}] must be an object`);
        continue;
      }
      const f = raw as unknown as QueryFilter;
      const type = typeof f.column === 'string' ? dataset.columns[f.column] : undefined;
      if (type === undefined) {
        errors.push(`filters[${i}]: unknown column "${String(f.column)}" for dataset ${input.dataset}`);
        continue;
      }
      if (!FILTER_OPS.includes(f.op)) {
        errors.push(`filters[${i}]: op must be one of: ${FILTER_OPS.join(', ')}`);
        continue;
      }
      if (f.op === 'in') {
        if (!Array.isArray(f.value) || f.value.length === 0 || f.value.length > MAX_IN_VALUES) {
          errors.push(`filters[${i}]: "in" needs an array of 1..${MAX_IN_VALUES} values`);
        } else if (f.value.some((v) => !checkScalarType(v, type))) {
          errors.push(`filters[${i}]: values must be ${type} (${f.column})`);
        }
      } else if (!checkScalarType(f.value, type)) {
        errors.push(`filters[${i}]: value must be ${type} (${f.column})`);
      }
    }
  }

  if (input.timeRange !== undefined) {
    const tr = input.timeRange;
    if (!isPlainObject(tr)) {
      errors.push('timeRange must be an object');
    } else {
      const t = tr as unknown as QueryTimeRange;
      if (t.last !== undefined && !(t.last in TIME_RANGE_INTERVALS)) {
        errors.push(`timeRange.last must be one of: ${Object.keys(TIME_RANGE_INTERVALS).join(', ')}`);
      }
      if (t.last !== undefined && (t.from !== undefined || t.to !== undefined)) {
        errors.push('timeRange: "last" cannot be combined with from/to');
      }
      if (t.from !== undefined && !isValidDateString(t.from)) errors.push('timeRange.from must be an ISO-8601 timestamp');
      if (t.to !== undefined && !isValidDateString(t.to)) errors.push('timeRange.to must be an ISO-8601 timestamp');
      if (
        t.last === undefined && t.from === undefined && t.to === undefined
      ) {
        errors.push('timeRange needs "last" or at least one of from/to');
      }
      if (isValidDateString(t.from) && isValidDateString(t.to) && Date.parse(t.from) > Date.parse(t.to)) {
        errors.push('timeRange.from must not be after timeRange.to');
      }
    }
  }

  if (input.orderBy !== undefined) {
    const ob = input.orderBy;
    if (!isPlainObject(ob)) {
      errors.push('orderBy must be an object');
    } else {
      const o = ob as { column?: unknown; direction?: unknown };
      const outs = outputColumns({
        dataset: String(input.dataset),
        dimensions: (Array.isArray(dimensions) ? dimensions : []).filter(
          (d): d is string => typeof d === 'string'
        ),
        measures: (Array.isArray(measures) ? measures : []).filter(
          (m): m is QueryMeasure =>
            isPlainObject(m) && typeof m.column === 'string' && typeof m.aggregate === 'string'
        ),
      });
      if (typeof o.column !== 'string' || !outs.includes(o.column)) {
        errors.push(`orderBy.column must be an output column (${outs.join(', ') || 'none'})`);
      }
      if (o.direction !== 'asc' && o.direction !== 'desc') {
        errors.push('orderBy.direction must be "asc" or "desc"');
      }
    }
  }

  if (input.limit !== undefined) {
    const l = input.limit;
    if (typeof l !== 'number' || !Number.isInteger(l) || l < 1 || l > MAX_LIMIT) {
      errors.push(`limit must be an integer between 1 and ${MAX_LIMIT}`);
    }
  }

  return errors;
}

// ─────────────────────────────────────────────────────────────
// Compilation (validated plan → parameterised SQL)
// ─────────────────────────────────────────────────────────────

/**
 * Compile a validated plan. Re-runs validation and throws on any error, so
 * callers can pass JSONB-stored plans straight from the DB safely.
 */
export function compileQueryDefinition(input: QueryDefinition): CompiledQuery {
  const errors = validateQueryDefinition(input);
  if (errors.length > 0) {
    throw new Error(`Invalid query definition: ${errors.join('; ')}`);
  }

  const dataset = DATASETS[input.dataset];
  if (!dataset) {
    // Unreachable — validateQueryDefinition already rejected unknown datasets —
    // but keeps the compile path total under noUncheckedIndexedAccess.
    throw new Error(`Invalid query definition: unknown dataset "${input.dataset}"`);
  }
  const dimensions = input.dimensions ?? [];
  const measures = input.measures ?? [];
  const params: unknown[] = [];
  const bind = (v: unknown): string => {
    params.push(v);
    return `$${params.length}`;
  };

  const select: string[] = dimensions.map((d) => `"${d}"`);
  for (const m of measures) {
    const alias = measureAlias(m);
    if (m.aggregate === 'count') {
      select.push(m.column === '*' ? `COUNT(*) AS "${alias}"` : `COUNT("${m.column}") AS "${alias}"`);
    } else {
      select.push(`${m.aggregate.toUpperCase()}("${m.column}") AS "${alias}"`);
    }
  }

  const where: string[] = [];
  const OP_SQL: Record<Exclude<FilterOp, 'in'>, string> = {
    eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=',
  };
  for (const f of input.filters ?? []) {
    if (f.op === 'in') {
      where.push(`"${f.column}" = ANY(${bind(f.value)})`);
    } else {
      where.push(`"${f.column}" ${OP_SQL[f.op]} ${bind(f.value)}`);
    }
  }

  const tr = input.timeRange;
  if (tr?.last) {
    // Preset key is validated above, so the interval literal is server-side.
    where.push(`"${dataset.timeColumn}" >= NOW() - INTERVAL '${TIME_RANGE_INTERVALS[tr.last]}'`);
  }
  if (tr?.from) where.push(`"${dataset.timeColumn}" >= ${bind(tr.from)}`);
  if (tr?.to) where.push(`"${dataset.timeColumn}" <= ${bind(tr.to)}`);

  let text = `SELECT ${select.join(', ')} FROM ${dataset.table}`;
  if (where.length > 0) text += ` WHERE ${where.join(' AND ')}`;
  if (measures.length > 0 && dimensions.length > 0) {
    text += ` GROUP BY ${dimensions.map((d) => `"${d}"`).join(', ')}`;
  }
  if (input.orderBy) {
    text += ` ORDER BY "${input.orderBy.column}" ${input.orderBy.direction.toUpperCase()}`;
  }
  text += ` LIMIT ${bind(input.limit ?? DEFAULT_LIMIT)}`;

  return { text, params, columns: outputColumns(input) };
}

export interface QueryResultRows {
  columns: string[];
  rows: Record<string, unknown>[];
}

/** Validate, compile, and execute a plan. Row count is capped by LIMIT. */
export async function runQueryDefinition(def: QueryDefinition): Promise<QueryResultRows> {
  const compiled = compileQueryDefinition(def);
  const result = await query(compiled.text, compiled.params);
  return { columns: compiled.columns, rows: result.rows as Record<string, unknown>[] };
}

// ─────────────────────────────────────────────────────────────
// Saved views (skynet.saved_queries, migration 209)
// ─────────────────────────────────────────────────────────────

export interface SavedQuery {
  id: string;
  name: string;
  description: string | null;
  definition: QueryDefinition;
  createdBy: string | null;
  shareToken: string | null;
  createdAt: string;
  updatedAt: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface SavedQueryRow {
  id: string;
  name: string;
  description: string | null;
  definition: QueryDefinition;
  created_by: string | null;
  share_token: string | null;
  created_at: string;
  updated_at: string;
}

function rowToSavedQuery(row: SavedQueryRow): SavedQuery {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    definition: row.definition,
    createdBy: row.created_by,
    shareToken: row.share_token,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type CreateSavedQueryResult =
  | { ok: true; savedQuery: SavedQuery }
  | { ok: false; reason: 'duplicate_name' };

/**
 * Persist a saved view. `shared: true` mints a share token; the definition
 * must already have passed validateQueryDefinition (compile re-checks at
 * run time, so a tampered JSONB row can never produce unsafe SQL).
 */
export async function createSavedQuery(input: {
  name: string;
  description?: string | null;
  definition: QueryDefinition;
  createdBy?: string | null;
  shared?: boolean;
}): Promise<CreateSavedQueryResult> {
  const shareToken = input.shared ? generateShareToken() : null;
  try {
    const result = await query(
      `INSERT INTO skynet.saved_queries (name, description, definition, created_by, share_token)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, description, definition, created_by, share_token, created_at, updated_at`,
      [
        input.name,
        input.description ?? null,
        JSON.stringify(input.definition),
        input.createdBy ?? null,
        shareToken,
      ],
    );
    return { ok: true, savedQuery: rowToSavedQuery(result.rows[0] as SavedQueryRow) };
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      return { ok: false, reason: 'duplicate_name' };
    }
    throw error;
  }
}

/** List saved views, most recently updated first. */
export async function listSavedQueries(limit = 200): Promise<SavedQuery[]> {
  const result = await query(
    `SELECT id, name, description, definition, created_by, share_token, created_at, updated_at
     FROM skynet.saved_queries
     ORDER BY updated_at DESC
     LIMIT $1`,
    [limit],
  );
  return (result.rows as SavedQueryRow[]).map(rowToSavedQuery);
}

/** Fetch one saved view by id. Malformed ids return null without SQL. */
export async function getSavedQuery(id: string): Promise<SavedQuery | null> {
  if (!UUID_REGEX.test(id)) return null;
  const result = await query(
    `SELECT id, name, description, definition, created_by, share_token, created_at, updated_at
     FROM skynet.saved_queries WHERE id = $1`,
    [id],
  );
  const row = result.rows[0] as SavedQueryRow | undefined;
  return row ? rowToSavedQuery(row) : null;
}

/** Delete a saved view (its public share link dies with it). */
export async function deleteSavedQuery(id: string): Promise<boolean> {
  if (!UUID_REGEX.test(id)) return false;
  const result = await query(
    `DELETE FROM skynet.saved_queries WHERE id = $1 RETURNING id`,
    [id],
  );
  return result.rows.length > 0;
}

/**
 * Enable/disable public sharing. Enabling mints a fresh token when the view
 * has none; disabling clears it, permanently revoking the public link.
 */
export async function setSavedQuerySharing(
  id: string,
  shared: boolean,
): Promise<SavedQuery | null> {
  if (!UUID_REGEX.test(id)) return null;
  const existing = await getSavedQuery(id);
  if (!existing) return null;
  const token = shared ? existing.shareToken ?? generateShareToken() : null;
  const result = await query(
    `UPDATE skynet.saved_queries
     SET share_token = $2, updated_at = NOW()
     WHERE id = $1
     RETURNING id, name, description, definition, created_by, share_token, created_at, updated_at`,
    [id, token],
  );
  return rowToSavedQuery(result.rows[0] as SavedQueryRow);
}

/**
 * Fetch a shared view by its capability token. Malformed tokens return null
 * without touching SQL (same defence-in-depth pattern as share-links).
 */
export async function getSharedQueryByToken(token: string): Promise<SavedQuery | null> {
  if (!isValidShareTokenFormat(token)) return null;
  const result = await query(
    `SELECT id, name, description, definition, created_by, share_token, created_at, updated_at
     FROM skynet.saved_queries WHERE share_token = $1`,
    [token],
  );
  const row = result.rows[0] as SavedQueryRow | undefined;
  return row ? rowToSavedQuery(row) : null;
}

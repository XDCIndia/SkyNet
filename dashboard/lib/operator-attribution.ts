/**
 * Operator attribution and operator-weighted diversity (Issue #646).
 *
 * Three concerns:
 *
 * 1. Operator registry (migration 160): known node operators keyed by a
 *    stable slug. Self-service registration lands unverified; `verified` is
 *    only set by a master API key holder (see the operators API route).
 *
 * 2. Attribution with source tracking: every node→operator mapping records
 *    HOW it was made — 'manual' (stored in skynet.operator_attributions via
 *    the API) or one of the clustering heuristics computed from live fleet
 *    data: 'registration_address' (shared masternode candidate owner),
 *    'coinbase' (shared coinbase), and 'ip_heuristic' (same IPv4 /24, same
 *    client type, and same node-name base after stripping trailing
 *    numbering). Manual attributions always win; heuristic clusters that
 *    contain a manually attributed node inherit that operator, otherwise
 *    they surface as unregistered pseudo-operators so concentration is
 *    still visible.
 *
 * 3. Operator-weighted diversity: concentration metrics (HHI, Nakamoto
 *    coefficient, top share) computed over operator node counts instead of
 *    raw nodes/clients — five nodes run by one operator count once.
 *
 * Degradation contract (mirrors lib/masternode-identity.ts): DB failures
 * caused by a missing migration 160 (undefined table, SQLSTATE 42P01)
 * return null/[] so API callers can answer with `persisted: false` instead
 * of a 500, and the diversity report still computes heuristic attributions.
 */

import { queryAll, queryOne } from './db';
import { logger } from './logger';
import { nakamotoCoefficient } from './decentralization';

export const MAX_OPERATOR_NAME_LENGTH = 128;
export const MAX_SLUG_LENGTH = 64;
export const MAX_URL_LENGTH = 255;
export const MAX_CONTACT_LENGTH = 255;
export const MAX_NOTE_LENGTH = 500;
export const MAX_NODE_KEY_LENGTH = 200;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AttributionSource = 'manual' | 'registration_address' | 'coinbase' | 'ip_heuristic';

export const ATTRIBUTION_SOURCES: AttributionSource[] = [
  'manual',
  'registration_address',
  'coinbase',
  'ip_heuristic',
];

export interface Operator {
  id: number;
  slug: string;
  name: string;
  website: string | null;
  contact: string | null;
  verified: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface OperatorInput {
  slug?: unknown;
  name?: unknown;
  website?: unknown;
  contact?: unknown;
}

export interface OperatorValidationResult {
  valid: boolean;
  error?: string;
  value?: Pick<Operator, 'slug' | 'name' | 'website' | 'contact'>;
}

/** One fleet node as seen by the clustering heuristics. */
export interface OperatorNodeInput {
  /** Ethstats node name — the node identity key. */
  name: string;
  coinbase: string | null;
  /** Candidate owner (registration address) from masternode snapshots. */
  owner: string | null;
  ip: string | null;
  clientType: string | null;
}

/** A persisted attribution row joined with its operator. */
export interface StoredAttribution {
  nodeKey: string;
  operatorSlug: string;
  operatorName: string;
  source: AttributionSource;
  confidence: number;
  note: string | null;
}

/** Per-node attribution in the computed report. */
export interface NodeAttribution {
  nodeKey: string;
  /** Registry slug, or the pseudo-operator key for unregistered clusters,
   *  or null when nothing could be inferred. */
  operator: string | null;
  operatorName: string | null;
  registered: boolean;
  source: AttributionSource | null;
  /** Cluster key that produced a heuristic attribution. */
  clusterKey: string | null;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-testable)
// ---------------------------------------------------------------------------

/** Normalize a node identity key: trimmed lowercase name. */
export function normalizeNodeKey(name: string | null | undefined): string {
  return (name ?? '').trim().toLowerCase();
}

/** Normalize a 0x/xdc address to lowercase 0x-prefixed form ('' when empty). */
export function normalizeAddress(address: string | null | undefined): string {
  if (!address) return '';
  const trimmed = address.trim().toLowerCase();
  if (trimmed === '') return '';
  return trimmed.replace(/^xdc/, '0x');
}

/** Derive a registry slug from a display name. */
export function slugify(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH);
}

/**
 * IPv4 /24 prefix ("203.0.113.7" → "203.0.113.0/24"). Returns null for
 * IPv6, hostnames, and malformed input — the /24 heuristic is IPv4-only.
 */
export function ip24Prefix(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(ip.trim());
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (octets.some(o => o > 255)) return null;
  return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
}

/**
 * Node-name base with trailing numbering stripped ("xdc-node-03" →
 * "xdc-node", "validator7" → "validator"). Operators commonly number a
 * fleet from one template; the shared base is the naming signal. Returns
 * null when nothing usable remains (name was all digits/separators).
 */
export function baseNodeName(name: string | null | undefined): string | null {
  const normalized = normalizeNodeKey(name);
  if (normalized === '') return null;
  const base = normalized.replace(/[\s._-]*\d+$/, '').replace(/[\s._-]+$/, '');
  return base.length >= 3 ? base : null;
}

interface Cluster {
  key: string;
  source: Exclude<AttributionSource, 'manual'>;
  nodeKeys: string[];
}

function groupBy<T>(items: T[], keyOf: (item: T) => string | null): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key == null) continue;
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/**
 * Cluster nodes by the three heuristics, in priority order:
 * registration_address → coinbase → ip_heuristic. A node joins at most one
 * cluster (the highest-priority one that claims it). Singletons carry no
 * signal — every cluster has ≥2 members. Clusters keyed by all-zero
 * addresses are ignored.
 */
export function clusterNodes(nodes: OperatorNodeInput[]): Cluster[] {
  const claimed = new Set<string>();
  const clusters: Cluster[] = [];

  const addClusters = (
    groups: Map<string, OperatorNodeInput[]>,
    source: Cluster['source'],
    prefix: string,
  ) => {
    for (const [groupKey, members] of groups) {
      const free = members.filter(n => !claimed.has(normalizeNodeKey(n.name)));
      if (free.length < 2) continue;
      const nodeKeys = free.map(n => normalizeNodeKey(n.name));
      for (const k of nodeKeys) claimed.add(k);
      clusters.push({ key: `${prefix}:${groupKey}`, source, nodeKeys });
    }
  };

  addClusters(
    groupBy(nodes, n => {
      const owner = normalizeAddress(n.owner);
      return owner !== '' && owner !== '0x0000000000000000000000000000000000000000' ? owner : null;
    }),
    'registration_address',
    'registration',
  );

  addClusters(
    groupBy(nodes, n => {
      const coinbase = normalizeAddress(n.coinbase);
      return coinbase !== '' && coinbase !== '0x0000000000000000000000000000000000000000'
        ? coinbase
        : null;
    }),
    'coinbase',
    'coinbase',
  );

  addClusters(
    groupBy(nodes, n => {
      const prefix = ip24Prefix(n.ip);
      const base = baseNodeName(n.name);
      const client = (n.clientType ?? '').trim().toLowerCase();
      if (!prefix || !base || client === '') return null;
      return `${prefix}|${client}|${base}`;
    }),
    'ip_heuristic',
    'ip',
  );

  return clusters;
}

/**
 * Merge stored (manual) attributions with heuristic clusters into one
 * per-node attribution list.
 *
 * Precedence: manual rows first. Then, highest-priority-first, each
 * cluster claims its still-unattributed members; the cluster's operator is
 * the manually attributed operator of any of its members (attribution
 * propagates across the cluster), else a pseudo-operator keyed by the
 * cluster (`registered: false`). Nodes no heuristic claims stay
 * unattributed (`operator: null, source: null`).
 */
export function attributeNodes(
  nodes: OperatorNodeInput[],
  manual: StoredAttribution[],
): NodeAttribution[] {
  const byNodeKey = new Map<string, NodeAttribution>();
  const manualByNode = new Map(manual.map(m => [normalizeNodeKey(m.nodeKey), m]));

  for (const node of nodes) {
    const nodeKey = normalizeNodeKey(node.name);
    if (nodeKey === '' || byNodeKey.has(nodeKey)) continue;
    const stored = manualByNode.get(nodeKey);
    byNodeKey.set(nodeKey, {
      nodeKey,
      operator: stored?.operatorSlug ?? null,
      operatorName: stored?.operatorName ?? null,
      registered: stored != null,
      source: stored ? 'manual' : null,
      clusterKey: null,
    });
  }

  for (const cluster of clusterNodes(nodes)) {
    const free = cluster.nodeKeys.filter(k => byNodeKey.get(k)?.operator == null);
    if (free.length === 0) continue;

    // Propagate a manual attribution held by any cluster member.
    const inherited = cluster.nodeKeys
      .map(k => manualByNode.get(k))
      .find((m): m is StoredAttribution => m != null);

    for (const nodeKey of free) {
      byNodeKey.set(nodeKey, {
        nodeKey,
        operator: inherited?.operatorSlug ?? cluster.key,
        operatorName: inherited?.operatorName ?? null,
        registered: inherited != null,
        source: cluster.source,
        clusterKey: cluster.key,
      });
    }
  }

  return Array.from(byNodeKey.values());
}

// ---------------------------------------------------------------------------
// Operator-weighted diversity
// ---------------------------------------------------------------------------

export interface OperatorShare {
  /** Registry slug or pseudo-operator cluster key. */
  key: string;
  name: string | null;
  registered: boolean;
  nodeCount: number;
  /** Share of attributed nodes, 0–1, three decimals. */
  share: number;
  /** Attribution sources that fed this operator, with node counts. */
  sources: Partial<Record<AttributionSource, number>>;
}

export interface OperatorDiversityReport {
  totalNodes: number;
  attributedCount: number;
  unattributedCount: number;
  /** Share of nodes with no attribution at all, 0–1, three decimals. */
  unattributedShare: number;
  /** Distinct operators (registered + unregistered clusters). */
  operatorCount: number;
  /** HHI over operator node shares (unattributed nodes excluded), 0–1. */
  hhi: number;
  /** Min operators controlling >1/3 of attributed nodes. */
  nakamotoCoefficient: number;
  topOperator: { key: string; name: string | null; nodeCount: number; share: number } | null;
  operators: OperatorShare[];
}

/**
 * Concentration metrics over operator node counts. Unattributed nodes are
 * excluded from the concentration weights (their ownership is unknown, not
 * independent) but reported separately so coverage gaps stay visible.
 */
export function computeOperatorDiversity(attributions: NodeAttribution[]): OperatorDiversityReport {
  const byOperator = new Map<string, OperatorShare>();

  for (const a of attributions) {
    if (a.operator == null) continue;
    let entry = byOperator.get(a.operator);
    if (!entry) {
      entry = {
        key: a.operator,
        name: a.operatorName,
        registered: a.registered,
        nodeCount: 0,
        share: 0,
        sources: {},
      };
      byOperator.set(a.operator, entry);
    }
    entry.nodeCount += 1;
    entry.registered = entry.registered || a.registered;
    if (entry.name == null && a.operatorName != null) entry.name = a.operatorName;
    if (a.source != null) {
      entry.sources[a.source] = (entry.sources[a.source] ?? 0) + 1;
    }
  }

  const attributedCount = attributions.filter(a => a.operator != null).length;
  const operators = Array.from(byOperator.values())
    .map(e => ({
      ...e,
      share: attributedCount > 0 ? Math.round((e.nodeCount / attributedCount) * 1000) / 1000 : 0,
    }))
    .sort((a, b) => b.nodeCount - a.nodeCount || a.key.localeCompare(b.key));

  const hhi = operators.reduce((sum, e) => sum + e.share * e.share, 0);
  const top = operators[0] ?? null;

  return {
    totalNodes: attributions.length,
    attributedCount,
    unattributedCount: attributions.length - attributedCount,
    unattributedShare:
      attributions.length > 0
        ? Math.round(((attributions.length - attributedCount) / attributions.length) * 1000) / 1000
        : 0,
    operatorCount: operators.length,
    hhi: Math.round(hhi * 1000) / 1000,
    nakamotoCoefficient: nakamotoCoefficient(operators.map(e => e.nodeCount), 1 / 3),
    topOperator: top
      ? { key: top.key, name: top.name, nodeCount: top.nodeCount, share: top.share }
      : null,
    operators,
  };
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

function optionalString(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') return undefined as unknown as null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validate operator registry input. Name is required; the slug defaults to
 * slugify(name) and must remain non-empty. Website must be an http(s) URL
 * when present; empty strings clear a field (stored as NULL).
 */
export function validateOperatorInput(input: OperatorInput): OperatorValidationResult {
  if (input == null || typeof input !== 'object') {
    return { valid: false, error: 'Request body must be an object' };
  }

  const name = optionalString(input.name);
  if (name === undefined || name == null) {
    return { valid: false, error: 'name is required' };
  }
  if (name.length > MAX_OPERATOR_NAME_LENGTH) {
    return { valid: false, error: `name must be at most ${MAX_OPERATOR_NAME_LENGTH} characters` };
  }

  const rawSlug = optionalString(input.slug);
  if (rawSlug === undefined) return { valid: false, error: 'slug must be a string' };
  const slug = slugify(rawSlug ?? name);
  if (slug === '') {
    return { valid: false, error: 'slug must contain at least one alphanumeric character' };
  }

  const website = optionalString(input.website);
  if (website === undefined) return { valid: false, error: 'website must be a string' };
  if (website != null) {
    if (website.length > MAX_URL_LENGTH) {
      return { valid: false, error: `website must be at most ${MAX_URL_LENGTH} characters` };
    }
    if (!isHttpUrl(website)) {
      return { valid: false, error: 'website must be an http(s) URL' };
    }
  }

  const contact = optionalString(input.contact);
  if (contact === undefined) return { valid: false, error: 'contact must be a string' };
  if (contact != null && contact.length > MAX_CONTACT_LENGTH) {
    return { valid: false, error: `contact must be at most ${MAX_CONTACT_LENGTH} characters` };
  }

  return { valid: true, value: { slug, name, website, contact } };
}

export interface AttributionInput {
  nodeKey?: unknown;
  operator?: unknown;
  note?: unknown;
}

export interface AttributionValidationResult {
  valid: boolean;
  error?: string;
  value?: { nodeKey: string; operatorSlug: string; note: string | null };
}

/** Validate a manual attribution: node key + operator slug are required. */
export function validateAttributionInput(input: AttributionInput): AttributionValidationResult {
  if (input == null || typeof input !== 'object') {
    return { valid: false, error: 'Request body must be an object' };
  }

  const nodeKeyRaw = optionalString(input.nodeKey);
  if (nodeKeyRaw === undefined || nodeKeyRaw == null) {
    return { valid: false, error: 'nodeKey is required' };
  }
  const nodeKey = normalizeNodeKey(nodeKeyRaw);
  if (nodeKey === '' || nodeKey.length > MAX_NODE_KEY_LENGTH) {
    return { valid: false, error: `nodeKey must be 1–${MAX_NODE_KEY_LENGTH} characters` };
  }

  const operatorRaw = optionalString(input.operator);
  if (operatorRaw === undefined || operatorRaw == null) {
    return { valid: false, error: 'operator is required' };
  }
  const operatorSlug = slugify(operatorRaw);
  if (operatorSlug === '') {
    return { valid: false, error: 'operator must be a valid slug' };
  }

  const note = optionalString(input.note);
  if (note === undefined) return { valid: false, error: 'note must be a string' };
  if (note != null && note.length > MAX_NOTE_LENGTH) {
    return { valid: false, error: `note must be at most ${MAX_NOTE_LENGTH} characters` };
  }

  return { valid: true, value: { nodeKey, operatorSlug, note } };
}

// ---------------------------------------------------------------------------
// Persistence (migration 160)
// ---------------------------------------------------------------------------

interface OperatorRow {
  id: string | number;
  slug: string;
  name: string;
  website: string | null;
  contact: string | null;
  verified: boolean;
  created_at: string;
  updated_at: string;
  node_count?: string | number;
}

function rowToOperator(r: OperatorRow): Operator & { nodeCount?: number } {
  return {
    id: Number(r.id),
    slug: r.slug,
    name: r.name,
    website: r.website,
    contact: r.contact,
    verified: r.verified,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.node_count != null ? { nodeCount: Number(r.node_count) } : {}),
  };
}

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
}

/**
 * Probe whether migration 160 has been applied. Used by API routes to set
 * the `persisted` degradation flag — the read/write helpers deliberately
 * swallow undefined-table errors and cannot distinguish "empty registry"
 * from "no table" on their own.
 */
export async function operatorRegistryAvailable(): Promise<boolean> {
  try {
    const row = await queryOne<{ reg: string | null }>(
      `SELECT to_regclass('skynet.operators') AS reg`,
    );
    return row?.reg != null;
  } catch {
    return false;
  }
}

/**
 * List registered operators with their attributed node counts, most
 * attributed first. Returns null when migration 160 has not been applied.
 */
export async function listOperators(): Promise<(Operator & { nodeCount: number })[] | null> {
  try {
    const rows = await queryAll<OperatorRow>(
      `SELECT o.id, o.slug, o.name, o.website, o.contact, o.verified,
              o.created_at, o.updated_at,
              COUNT(a.node_key) AS node_count
         FROM skynet.operators o
         LEFT JOIN skynet.operator_attributions a ON a.operator_id = o.id
        GROUP BY o.id
        ORDER BY node_count DESC, o.slug ASC`,
    );
    return rows.map(r => ({ ...rowToOperator(r), nodeCount: Number(r.node_count ?? 0) }));
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[OperatorAttribution] Tables unavailable (migration 160?)', {
      error: (error as Error).message,
    });
    return null;
  }
}

/**
 * Register or update an operator. `verified` is honored only when the
 * caller passes `allowVerify: true` (master API key). Returns the stored
 * operator, or null when persistence is unavailable.
 */
export async function upsertOperator(
  input: Pick<Operator, 'slug' | 'name' | 'website' | 'contact'>,
  options: { verified?: boolean; allowVerify?: boolean } = {},
): Promise<Operator | null> {
  const verified = options.allowVerify === true && options.verified === true;
  try {
    const row = await queryOne<OperatorRow>(
      `INSERT INTO skynet.operators (slug, name, website, contact, verified)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (slug) DO UPDATE SET
         name       = EXCLUDED.name,
         website    = EXCLUDED.website,
         contact    = EXCLUDED.contact,
         -- Verification survives re-registration only when the contact did
         -- not change; a changed contact must be re-verified.
         verified   = CASE
           WHEN $5 THEN TRUE
           WHEN skynet.operators.contact IS NOT DISTINCT FROM EXCLUDED.contact
             THEN skynet.operators.verified
           ELSE FALSE
         END,
         updated_at = NOW()
       RETURNING id, slug, name, website, contact, verified, created_at, updated_at`,
      [input.slug, input.name, input.website, input.contact, verified],
    );
    return row ? rowToOperator(row) : null;
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[OperatorAttribution] Tables unavailable (migration 160?)', {
      error: (error as Error).message,
    });
    return null;
  }
}

/**
 * List all stored attributions joined with their operators. Returns null
 * when migration 160 has not been applied.
 */
export async function listAttributions(): Promise<StoredAttribution[] | null> {
  try {
    const rows = await queryAll<{
      node_key: string;
      slug: string;
      name: string;
      source: AttributionSource;
      confidence: string | number;
      note: string | null;
    }>(
      `SELECT a.node_key, o.slug, o.name, a.source, a.confidence, a.note
         FROM skynet.operator_attributions a
         JOIN skynet.operators o ON o.id = a.operator_id
        ORDER BY a.node_key ASC`,
    );
    return rows.map(r => ({
      nodeKey: r.node_key,
      operatorSlug: r.slug,
      operatorName: r.name,
      source: r.source,
      confidence: Number(r.confidence),
      note: r.note,
    }));
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[OperatorAttribution] Tables unavailable (migration 160?)', {
      error: (error as Error).message,
    });
    return null;
  }
}

export type UpsertAttributionResult =
  | { status: 'ok'; attribution: StoredAttribution }
  | { status: 'unknown_operator' }
  | { status: 'unavailable' };

/**
 * Create or replace a manual attribution (source='manual', confidence 1).
 * Manual attributions override clustering heuristics in the diversity
 * report. Idempotent via the node_key primary key.
 */
export async function upsertManualAttribution(
  nodeKey: string,
  operatorSlug: string,
  note: string | null,
): Promise<UpsertAttributionResult> {
  try {
    const row = await queryOne<{
      node_key: string;
      slug: string;
      name: string;
      source: AttributionSource;
      confidence: string | number;
      note: string | null;
    }>(
      `INSERT INTO skynet.operator_attributions (node_key, operator_id, source, confidence, note)
       SELECT $1, o.id, 'manual', 1.0, $3
         FROM skynet.operators o
        WHERE o.slug = $2
       ON CONFLICT (node_key) DO UPDATE SET
         operator_id = EXCLUDED.operator_id,
         source      = 'manual',
         confidence  = 1.0,
         note        = EXCLUDED.note,
         updated_at  = NOW()
       RETURNING node_key, $2 AS slug,
                 (SELECT name FROM skynet.operators WHERE slug = $2) AS name,
                 source, confidence, note`,
      [nodeKey, operatorSlug, note],
    );
    if (!row) return { status: 'unknown_operator' };
    return {
      status: 'ok',
      attribution: {
        nodeKey: row.node_key,
        operatorSlug: row.slug,
        operatorName: row.name,
        source: row.source,
        confidence: Number(row.confidence),
        note: row.note,
      },
    };
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[OperatorAttribution] Tables unavailable (migration 160?)', {
      error: (error as Error).message,
    });
    return { status: 'unavailable' };
  }
}

/**
 * Remove an attribution. Returns false when the row did not exist or
 * persistence is unavailable — callers probe operatorRegistryAvailable()
 * to distinguish.
 */
export async function deleteAttribution(nodeKey: string): Promise<boolean> {
  try {
    const row = await queryOne<{ node_key: string }>(
      `DELETE FROM skynet.operator_attributions WHERE node_key = $1 RETURNING node_key`,
      [nodeKey],
    );
    return row != null;
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[OperatorAttribution] Tables unavailable (migration 160?)', {
      error: (error as Error).message,
    });
    return false;
  }
}

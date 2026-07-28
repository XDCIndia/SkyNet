/**
 * Global entity search (#374, ADR-007).
 *
 * ADR-007 splits #374 in two: this module implements the "entity search"
 * half only — nodes, validators/masternodes, and labelled addresses.
 * Block/transaction search is explicitly out of scope, deferred to #794
 * (a chain-data indexer already exists for #50/#51 with a ~6h window, but
 * search-by-hash/number over it is a separate, not-yet-built feature).
 *
 * Performance discipline (this DB caused several outages the day this was
 * written from unbounded queries):
 *  - Every query here takes a caller-supplied limit through `clampSearchLimit`
 *    — never a raw parseInt.
 *  - `skynet.nodes` (133 rows) and `skynet.masternode_snapshots` (~1900 rows,
 *    growing) are both small enough for a plain ILIKE scan today; see the PR
 *    description for EXPLAIN ANALYZE plans. `node_metrics` (4.9M rows) is
 *    never touched by search.
 *  - The entity-label registry (`lib/entity-labels.ts`) is an in-memory map
 *    reloaded from a JSON file every 60s — no DB round trip at all.
 *  - All user input reaches SQL only as bound parameters ($1, $2, ...); LIKE
 *    metacharacters in the search term are escaped so `%`/`_` in a query are
 *    matched literally rather than expanding as wildcards.
 */

import { query } from '@/lib/db';
import { toXdcAddress } from '@/lib/ui-utils';
import { listEntityLabels } from '@/lib/entity-labels';

// ─── Shared helpers ─────────────────────────────────────────────────────────

export const DEFAULT_SEARCH_LIMIT = 5;
export const MAX_SEARCH_LIMIT = 20;
export const MAX_QUERY_LENGTH = 128;

/**
 * Clamp a caller-supplied `limit` query param to a safe range.
 *
 * A bare `parseInt` was a real defect elsewhere in this codebase today
 * (`?limit=abc` returning 500) — this always returns a finite, positive
 * integer no larger than `max`, regardless of what garbage comes in.
 */
export function clampSearchLimit(
  raw: string | null | undefined,
  def: number = DEFAULT_SEARCH_LIMIT,
  max: number = MAX_SEARCH_LIMIT,
): number {
  if (raw == null || raw === '') return def;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || Number.isNaN(n) || n <= 0) return def;
  return Math.min(Math.trunc(n), max);
}

/** Escape LIKE/ILIKE metacharacters so a search term matches literally. */
export function escapeLikeTerm(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

/** Trim and cap query length; returns '' for empty/whitespace-only input. */
export function normalizeSearchQuery(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.trim().slice(0, MAX_QUERY_LENGTH);
}

// ─── Nodes ──────────────────────────────────────────────────────────────────

export interface NodeSearchResult {
  id: string;
  name: string;
  role: string;
  status: string | null;
  network: string | null;
  chainId: number | string | null;
  clientType: string | null;
  blockHeight: number | string | null;
  isActive: boolean;
  lastHeartbeat: string | null;
  /** Present only for authenticated callers — see filterNodeResult. */
  nodeIp?: string | null;
  host?: string | null;
}

/**
 * Search `skynet.nodes` by name / host / node_ip.
 *
 * Table is 133 rows today (see PR description for EXPLAIN) — a plain ILIKE
 * scan is well under a millisecond and needs no index. Revisit if fleet size
 * grows by orders of magnitude.
 */
export async function searchNodes(term: string, limit: number): Promise<NodeSearchResult[]> {
  const escaped = escapeLikeTerm(term.toLowerCase());
  const sql = `
    SELECT
      id, name, role, status, network, chain_id, client_type,
      block_height, is_active, last_heartbeat, node_ip, host
    FROM skynet.nodes
    WHERE is_active = true
      AND (
        name ILIKE '%' || $1 || '%' ESCAPE '\\'
        OR host ILIKE '%' || $1 || '%' ESCAPE '\\'
        OR node_ip ILIKE '%' || $1 || '%' ESCAPE '\\'
      )
    ORDER BY last_heartbeat DESC NULLS LAST
    LIMIT $2
  `;
  const result = await query(sql, [escaped, limit]);
  return result.rows.map((row: any) => ({
    id: row.id,
    name: row.name,
    role: row.role,
    status: row.status,
    network: row.network,
    chainId: row.chain_id,
    clientType: row.client_type,
    blockHeight: row.block_height,
    isActive: row.is_active,
    lastHeartbeat: row.last_heartbeat,
    nodeIp: row.node_ip,
    host: row.host,
  }));
}

/**
 * Strip node-operator identity fields for unauthenticated callers — same
 * policy as app/api/v1/nodes/route.ts and app/api/peers/route.ts: anonymous
 * callers get aggregates/identifiers, authenticated callers get identities.
 */
export function filterNodeResult(node: NodeSearchResult, isAuthenticated: boolean): NodeSearchResult {
  if (isAuthenticated) return node;
  const { nodeIp, host, ...rest } = node;
  return rest;
}

// ─── Validators / masternodes ──────────────────────────────────────────────

export interface ValidatorSearchResult {
  address: string;
  xdcAddress: string;
  status: string;
  owner: string | null;
  stakeXdc: string | null;
  voterCount: number | null;
  ethstatsName: string | null;
  epoch: number | null;
  collectedAt: string;
}

/**
 * Search the latest snapshot per address in `skynet.masternode_snapshots`
 * (issue #811's collector; ~1900 rows today, growing) by address or
 * ethstats name. Validator addresses and stake are already public via
 * `/api/v1/masternodes` and `/explorer` without auth, so no field
 * filtering is applied here.
 */
export async function searchValidators(term: string, limit: number): Promise<ValidatorSearchResult[]> {
  const escaped = escapeLikeTerm(term.toLowerCase());
  const sql = `
    WITH latest AS (
      SELECT DISTINCT ON (address)
        address, status, owner, stake_xdc, voter_count, ethstats_name, epoch, collected_at
      FROM skynet.masternode_snapshots
      WHERE address ILIKE '%' || $1 || '%' ESCAPE '\\'
         OR ethstats_name ILIKE '%' || $1 || '%' ESCAPE '\\'
      ORDER BY address, collected_at DESC
    )
    SELECT * FROM latest
    ORDER BY collected_at DESC
    LIMIT $2
  `;
  const result = await query(sql, [escaped, limit]);
  return result.rows.map((row: any) => ({
    address: row.address,
    xdcAddress: toXdcAddress(row.address),
    status: row.status,
    owner: row.owner,
    stakeXdc: row.stake_xdc,
    voterCount: row.voter_count,
    ethstatsName: row.ethstats_name,
    epoch: row.epoch,
    collectedAt: row.collected_at,
  }));
}

// ─── Labelled addresses ─────────────────────────────────────────────────────

export interface AddressSearchResult {
  address: string;
  xdcAddress: string;
  label: string;
  category: string;
  entity?: string;
}

/**
 * Search the curated entity-label registry (issue #726). In-memory, reloaded
 * from config/entity-labels.json every 60s — no DB round trip.
 */
export function searchAddresses(term: string, limit: number): AddressSearchResult[] {
  const { labels } = listEntityLabels({ q: term, limit });
  return labels.map((l) => ({
    address: l.address,
    xdcAddress: toXdcAddress(l.address),
    label: l.label,
    category: l.category,
    ...(l.entity ? { entity: l.entity } : {}),
  }));
}

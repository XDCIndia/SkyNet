/**
 * lib/share-links.ts — public shareable read-only dashboard links
 * (issue #500, public-good mode).
 *
 * A share link is an opaque token that renders a curated, read-only stats
 * view at /share/<token> — a subset of /stats (network summary + node
 * table) with NO auth required and NO IPs: the payload is the same masked
 * anonymous variant the public WS/SSR paths serve (lib/stats-payload,
 * issue #599 pattern) with the `ip` field additionally nulled, so even
 * display-masked octets never leave the server on this surface.
 *
 * SECURITY:
 * - Tokens are 192 bits of CSPRNG entropy, base64url — unguessable and
 *   safe in path segments. The token IS the capability; there is no
 *   listing endpoint on the public surface.
 * - Format is validated before any DB query, so a hostile token can never
 *   reach SQL (defence in depth — queries are parameterised anyway).
 * - `label` is operator-provided free text and is only ever rendered via
 *   React JSX escaping (never dangerouslySetInnerHTML).
 * - Revoked/expired links render a "no longer available" page — never
 *   data, and the status is computed server-side from wall-clock `now`.
 */

import crypto from 'crypto';
import { fetchAnonStatsNodesPayload } from './stats-payload';
import type { StatsQueryErrorLogger, StatsQueryFn } from './stats-payload';
import type { StatsNodesPayload } from './hooks/useWebSocket';

/** 24 bytes = 192 bits of entropy, base64url → exactly 32 chars. */
export const SHARE_TOKEN_REGEX = /^[A-Za-z0-9_-]{32}$/;

export function generateShareToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

/** Cheap syntactic gate applied before any DB lookup. */
export function isValidShareTokenFormat(token: string): boolean {
  return SHARE_TOKEN_REGEX.test(token);
}

export interface ShareLinkRow {
  id: string;
  token: string;
  label: string | null;
  created_by: string | null;
  created_at: string | Date;
  expires_at: string | Date | null;
  revoked_at: string | Date | null;
}

export type ShareLinkStatus = 'active' | 'revoked' | 'expired' | 'not_found';

/**
 * Pure status evaluation — the single place the active/revoked/expired
 * decision is made (page + tests). Revocation wins over expiry so an
 * admin kill-switch is effective even on a non-expiring link.
 */
export function evaluateShareLink(
  row: ShareLinkRow | null,
  now: Date = new Date(),
): ShareLinkStatus {
  if (!row) return 'not_found';
  if (row.revoked_at) return 'revoked';
  if (row.expires_at && new Date(row.expires_at).getTime() <= now.getTime()) return 'expired';
  return 'active';
}

/**
 * Fetch a share link by token. Returns null for unknown tokens AND for
 * malformed ones (the format gate runs first, so junk never reaches SQL).
 */
export async function fetchShareLinkByToken(
  queryFn: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>,
  token: string,
): Promise<ShareLinkRow | null> {
  if (!isValidShareTokenFormat(token)) return null;
  const result = await queryFn(
    `SELECT id, token, label, created_by, created_at, expires_at, revoked_at
     FROM skynet.share_links
     WHERE token = $1`,
    [token],
  );
  return (result.rows[0] as ShareLinkRow | undefined) ?? null;
}

/**
 * The payload a share page renders: the masked anonymous /stats frame
 * (issue #599 pattern) with the `ip` field nulled outright — the share
 * surface publishes no IP information at all, not even display-masked
 * octets. Embedded IPs in operator-controlled names/client strings are
 * already masked by buildNodesMessageData(maskIps=true).
 */
export async function fetchShareStatsPayload(
  queryFn: StatsQueryFn,
  onQueryError?: StatsQueryErrorLogger,
): Promise<StatsNodesPayload> {
  const payload = await fetchAnonStatsNodesPayload(queryFn, onQueryError);
  return {
    ...payload,
    nodes: payload.nodes.map((node) => ({ ...node, ip: null })),
  };
}

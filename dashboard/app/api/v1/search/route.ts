import { NextRequest, NextResponse } from 'next/server';
import { explorerLinksFor } from '@/lib/explorer-links';
import { authenticateRequest } from '@/lib/auth';
import {
  clampSearchLimit,
  filterNodeResult,
  normalizeSearchQuery,
  searchAddresses,
  searchNodes,
  searchValidators,
} from '@/lib/search';

// Hits Postgres at request time — must never be pre-rendered at build.
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/search — Global entity search (#374, ADR-007).
 *
 * Aggregates across the entity types SkyNet actually has data for today:
 * nodes (skynet.nodes), validators (skynet.masternode_snapshots via #811's
 * collector), and labelled addresses (the curated registry behind
 * /api/v1/labels). Grouped, typed results: `{ nodes, validators, addresses }`.
 *
 * Deliberately NOT in scope (ADR-007 splits #374): block and transaction
 * search. That requires either a chain-data indexer or a deep-link-out to an
 * external explorer, and is tracked separately as #794. Do not extend this
 * endpoint to search chain_blocks/chain_transactions without re-reading that
 * ADR — the split was intentional, not an oversight.
 *
 * Auth: optional, same pattern as /api/peers and /api/v1/nodes. An empty or
 * missing Authorization header still returns 200 with results — validators
 * and labelled addresses are already public elsewhere in this API (no auth
 * on /api/v1/masternodes or /api/v1/labels), so gating the whole endpoint
 * would only hide node data that has its own field-level policy. Anonymous
 * callers get node results with `nodeIp`/`host` stripped (mirrors
 * app/api/v1/nodes/route.ts's filterPublicFields); authenticated callers
 * (any valid API key or RBAC session) get the full node identity.
 *
 * Query params:
 *   q     — search term, matched against node name/host/IP, validator
 *           address/ethstats name, and label/address/entity. Empty or
 *           whitespace-only returns empty groups without touching the DB.
 *   limit — max results per entity type (not a combined total). Clamped to
 *           1..20, default 5 — never trusts a raw parseInt (a `?limit=abc`
 *           500 was a real defect elsewhere in this codebase).
 */
export async function GET(request: NextRequest) {
  const startedAt = Date.now();
  try {
    const auth = await authenticateRequest(request);
    const isAuthenticated = auth.valid;

    const { searchParams } = new URL(request.url);
    const q = normalizeSearchQuery(searchParams.get('q'));
    const limit = clampSearchLimit(searchParams.get('limit'));

    if (!q) {
      return NextResponse.json({
        success: true,
        query: q,
        nodes: [],
        validators: [],
        addresses: [],
        explorerLinks: [],
        tookMs: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
      });
    }

    // Query in parallel and cap per-source counts (ADR-007 consequence:
    // "aggregating three sources in one endpoint invites N+1 latency").
    // Address-label search is synchronous/in-memory, no round trip needed.
    const [nodeRows, validatorRows] = await Promise.all([
      searchNodes(q, limit),
      searchValidators(q, limit),
    ]);
    const addressRows = searchAddresses(q, limit);

    const nodes = nodeRows.map((n) => filterNodeResult(n, isAuthenticated));

    return NextResponse.json({
      success: true,
      query: q,
      nodes,
      validators: validatorRows,
      addresses: addressRows,
      // #794 / ADR-007: block and transaction lookup deep-links OUT to public
      // explorers rather than querying a local index. The chain indexer only
      // covers chains 50/51 on a rolling window — precisely the two chains that
      // have explorers — so an index answers strictly less for more cost.
      // Empty for terms that are not a hash/block-number/address, and for
      // chains with no known explorer (never a fabricated URL).
      explorerLinks: explorerLinksFor(q),
      tookMs: Date.now() - startedAt,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error in global search:', error);
    return NextResponse.json(
      {
        success: false,
        error: 'Search failed',
        message: error.message,
      },
      { status: 500 },
    );
  }
}

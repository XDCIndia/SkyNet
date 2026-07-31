/**
 * Operator-maintained RPC/WS endpoint registry (#942 part 3).
 *
 * `skynet.nodes.rpc_url`/`ws_url` exist but are NULL for all 95 live nodes
 * (verified 2026-07-31), and the ethstats wire protocol carries no
 * endpoint/port field at all — there is nothing to read this from. The
 * owner explicitly chose an operator-maintained registry over the other two
 * options surveyed in #942:
 *   - agent-reported: correct, but only ~3 of ~540 nodes run the SkyNet
 *     agent (#845/#837) — it would populate almost nothing without a fleet
 *     rollout that is out of scope here.
 *   - active probing (8545/8546 against each node's IP): most of this fleet
 *     is THIRD-PARTY infrastructure (ethstats peers belonging to other
 *     operators) — probing it would be an unsolicited port scan of
 *     machines this project does not operate. Out of scope by design, not
 *     merely deferred (#942 explicitly rejects this for anything but a
 *     narrow, explicit allowlist of owner-operated hosts, which is exactly
 *     what this file already gives the owner without any probing at all).
 *
 * Follows `lib/chains.ts`'s exact precedent: a typed, dependency-free (no
 * env/db imports — safe to import from client components), version-
 * controlled TS module, reviewable in a diff. No migration (#942: node ids
 * here are owner-assigned, not database rows) and no admin write API — a
 * committed, reviewable registry IS the whole point; a write API would
 * reintroduce exactly the kind of live, unreviewed mutation this design
 * avoids.
 *
 * ── KEY CHOICE ──────────────────────────────────────────────────────────
 * `${chainId}:${name}` — the SAME composite key
 * `app/api/v1/stats/node-baselines/route.ts` already uses for per-node
 * correlation (see that route's own doc comment), backed by
 * `skynet.nodes`' real `nodes_name_chain_key` UNIQUE(name, chain_id)
 * constraint (verified against the live schema 2026-08-01) — so this key is
 * unique at the source, not just convenient.
 *
 * Deliberately NOT `nodeRowKey` (`name|ip|chainId`, lib/stats-freshness.ts):
 * `ip` is masked for anonymous consumers (lib/mask-ip.ts drops the last
 * IPv4 octet) and can differ between the authenticated and anon views of
 * the exact same node, so folding it into a registry key would force the
 * owner to maintain parallel masked/unmasked entries for one physical node.
 *
 * `name` alone is already known to be unstable — ethstats node names often
 * embed an IP and change when it does (the reason `nodeRowKey` added `ip`
 * in the first place, #879/#848). This registry does not solve that
 * instability; it degrades through it SAFELY:
 *
 *   1. A node is renamed (or its embedded IP changes) -> its live
 *      `${chainId}:${name}` key changes.
 *   2. `lookupNodeEndpoints` is now called with the NEW key. The registry
 *      entry is still filed under the OLD name, so the lookup MISSES.
 *   3. The node renders `unmeasured` with NODE_ENDPOINTS_UNMEASURED_REASON —
 *      it is NEVER matched to a different node's entry, because the
 *      composite key must match exactly; a miss can only ever produce
 *      "nothing recorded", never a wrong endpoint attributed to the wrong
 *      node.
 *   4. The stale entry itself is inert (matches nothing) until an operator
 *      notices and updates the registry with the node's new name — a
 *      manual, reviewable fix, which is the accepted tradeoff of an
 *      operator-maintained registry over a live-writable one.
 *
 * ── SECURITY (non-negotiable) ───────────────────────────────────────────
 * This file is committed to a PUBLIC repository. REGISTRY may only ever
 * contain plain `host:port` endpoints for nodes the OWNER OPERATES — never
 * a URL containing a userinfo component (`user:pass@`), a query string, an
 * API key, a token, or anything else that would make this an authenticated
 * or private endpoint. This repo had a real credential-exposure incident
 * (#911); a convenience registry like this is exactly how the next one
 * happens. `assertRegistrySafe()` below runs at MODULE LOAD TIME (so
 * merely importing this file in tests/build fails fast on a violation, not
 * only when a dedicated test runs it), and
 * `__tests__/lib/node-endpoints.test.ts` asserts the same thing explicitly
 * so CI reports it by name rather than as an opaque import-time throw.
 *
 * The REGISTRY below ships with ONE documented example entry using an
 * RFC 5737 TEST-NET-3 address (203.0.113.0/24 — reserved for
 * documentation, never a real routable host; this exact address already
 * appears as a documentation placeholder elsewhere in this codebase, see
 * lib/stats-payload.ts). It is not a real node. The owner populates real
 * entries for nodes they operate.
 */

export interface NodeEndpoints {
  /** JSON-RPC HTTP endpoint — plain `host:port`, no scheme, no path. `null` when not recorded. */
  rpcHostPort: string | null;
  /** WebSocket endpoint — plain `host:port`, no scheme, no path. `null` when not recorded. */
  wsHostPort: string | null;
  /** Optional free-text operator note (e.g. "internal only", "no ws exposed"). Never a place for a credential. */
  note?: string;
}

/** `${chainId}:${name}` — see this file's header for why. */
export function nodeEndpointKey(chainId: number, name: string): string {
  return `${chainId}:${name}`;
}

const REGISTRY: Readonly<Record<string, NodeEndpoints>> = {
  // EXAMPLE ENTRY — keep this comment block when editing this file.
  //
  // Key: `${chainId}:${name}`, where `name` is the EXACT ethstats node name
  // string (case-sensitive) for a node THIS OWNER operates.
  //
  // Value: plain `host:port` only. No `http://`/`ws://` scheme, no
  // credentials, no query string, no path. See assertRegistrySafe() below —
  // an entry violating this fails the test suite AND throws at import time.
  '50:example-validator-01': {
    rpcHostPort: '203.0.113.10:8545',
    wsHostPort: '203.0.113.10:8546',
    note:
      'Documented example only — 203.0.113.10 is an RFC 5737 TEST-NET-3 address, not a real routable host. Replace/remove this entry and add real owner-operated nodes here.',
  },
};

/** Reachable without a mouse (rendered in a `<details>`, never `title=` — see #941's convention). */
export const NODE_ENDPOINTS_UNMEASURED_REASON =
  'No endpoint recorded in the operator registry (lib/node-endpoints.ts) — ethstats does not carry an endpoint field, and this node does not run the SkyNet agent. Never inferred as ip:8545 — a guessed port would look authoritative and could be wrong.';

/** Raw registry lookup — `null` when this node has no entry (including because it was renamed; see this file's header). */
export function lookupNodeEndpoints(chainId: number, name: string): NodeEndpoints | null {
  return REGISTRY[nodeEndpointKey(chainId, name)] ?? null;
}

export type NodeEndpointsDisplay =
  | { state: 'recorded'; endpoints: NodeEndpoints }
  | { state: 'unmeasured'; reason: string };

/** The single place callers resolve a node's endpoints — never inline `REGISTRY[...]` elsewhere. */
export function resolveNodeEndpoints(chainId: number, name: string): NodeEndpointsDisplay {
  const entry = lookupNodeEndpoints(chainId, name);
  if (!entry) return { state: 'unmeasured', reason: NODE_ENDPOINTS_UNMEASURED_REASON };
  return { state: 'recorded', endpoints: entry };
}

// ---------------------------------------------------------------------------
// Security guard — see this file's header. Exported so the dedicated test
// file can assert on it by name (rather than relying solely on the
// module-load throw below, which would report as an opaque import failure).
// ---------------------------------------------------------------------------

/** Matches a URL scheme (`://`), userinfo separator (`@`), query string (`?`), or fragment (`#`) — none of which belong in a bare host:port. */
const FORBIDDEN_URL_SHAPE = /(:\/\/)|(@)|(\?)|(#)/;

/** Substrings that suggest a credential/token/secret rather than a bare endpoint — a heuristic backstop, not a formal proof, per #911's "a convenience registry is exactly how the next one happens". */
const CREDENTIAL_LIKE = /apikey|api[_-]?key|token|secret|password|passwd|bearer|auth[_-]?header/i;

/** `host:port` shape only — a bare hostname/IPv4, or a bracketed IPv6 literal, followed by `:` and 1-5 digits. */
const HOST_PORT_SHAPE = /^[a-zA-Z0-9.-]+:\d{1,5}$|^\[[0-9a-fA-F:]+\]:\d{1,5}$/;

/**
 * Whether a single endpoint string is a safe, plain `host:port` — no
 * scheme, no userinfo, no query string, no fragment, and nothing resembling
 * a credential/token/key. Exported for direct unit testing.
 */
export function isSafeHostPortEndpoint(value: string): boolean {
  if (typeof value !== 'string' || value.trim() === '') return false;
  if (FORBIDDEN_URL_SHAPE.test(value)) return false;
  if (CREDENTIAL_LIKE.test(value)) return false;
  return HOST_PORT_SHAPE.test(value);
}

export interface RegistryViolation {
  key: string;
  field: 'rpcHostPort' | 'wsHostPort';
  value: string;
}

/**
 * Scan the whole REGISTRY for anything unsafe — a userinfo component, a
 * query string, or anything resembling a credential/token/key (#942's
 * explicit, non-negotiable requirement). Returns every violation found
 * (never stops at the first) so a reviewer sees the full extent of a bad
 * commit at once.
 */
export function findRegistryViolations(): RegistryViolation[] {
  const violations: RegistryViolation[] = [];
  for (const [key, endpoints] of Object.entries(REGISTRY)) {
    (['rpcHostPort', 'wsHostPort'] as const).forEach((field) => {
      const value = endpoints[field];
      if (value != null && !isSafeHostPortEndpoint(value)) {
        violations.push({ key, field, value });
      }
    });
  }
  return violations;
}

/**
 * Throws if ANY registry entry is unsafe. Called at module load time below
 * so merely importing this file (in a route, a component, or a test) fails
 * fast on a violation — not only when a dedicated security test happens to
 * run. This is a deliberate belt-and-suspenders duplicate of what
 * `__tests__/lib/node-endpoints.test.ts` also asserts explicitly (so CI
 * names the failure clearly rather than surfacing an opaque import-time
 * throw from an unrelated test file that happened to import this module
 * first).
 */
export function assertRegistrySafe(): void {
  const violations = findRegistryViolations();
  if (violations.length > 0) {
    const detail = violations.map((v) => `${v.key}.${v.field} = "${v.value}"`).join('; ');
    throw new Error(
      `lib/node-endpoints.ts REGISTRY contains ${violations.length} unsafe entr${violations.length === 1 ? 'y' : 'ies'} (userinfo/query/credential-like value) — this file is committed to a public repo and must only ever hold plain host:port endpoints: ${detail}`
    );
  }
}

assertRegistrySafe();

/**
 * SQL for GET /api/v1/consensus/health-score, split out of route.ts.
 *
 * Next.js restricts app-router `route.ts` files to a fixed set of exports
 * (GET, POST, dynamic, ...) and rejects anything else at build time, so this
 * constant cannot live in route.ts itself despite being small and
 * route-specific. Living in its own module also lets
 * __tests__/api/v1/consensus/health-score.test.ts import the exact string and
 * run it against a real Postgres as a regression guard.
 */

// #820: was `SELECT DISTINCT consensus_epoch ... ORDER BY collected_at DESC`,
// which Postgres rejects outright (every ORDER BY expression must appear in
// the select list under DISTINCT) — this 500'd on every call. DISTINCT was
// redundant with LIMIT 1 anyway, so it is simply dropped. Also bounded to the
// same 1-hour window as the other queries in the route: node_metrics has
// ~4.5M rows, and an unbounded/24h-bounded scan for a (currently always-
// absent) non-null consensus_epoch costs 250-320ms because Postgres must scan
// every row in range to prove none match; the 1h window keeps it at ~30ms
// (measured against production).
export const EPOCH_QUERY = `
  SELECT consensus_epoch
  FROM skynet.node_metrics
  WHERE consensus_epoch IS NOT NULL
    AND collected_at > NOW() - INTERVAL '1 hour'
  ORDER BY collected_at DESC
  LIMIT 1
`;

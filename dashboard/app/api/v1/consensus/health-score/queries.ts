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

// #850: the route used to derive "current epoch" from
// skynet.node_metrics.consensus_epoch, which is NULL in all 5.4M+ rows (the
// Go agent never computes or sends a consensus object — see #835). That made
// the epoch lookup, and every query filtered by it, permanently empty. Epoch
// resolution now goes through lib/consensus-epoch.ts's getCurrentEpoch(),
// which reads skynet.masternode_snapshots (populated and growing since
// #811). This file no longer needs its own epoch query.

// #850: participation is sourced from skynet.masternode_snapshots — the same
// real, populated table getCurrentEpoch() reads — rather than
// node_metrics.block_producer/vote_participation_percent, which (like
// consensus_epoch and qc_valid) are NULL in every row because the agent never
// sends them. "Active" here means the masternode contract currently reports
// this address as an active (in-rotation) validator for the given epoch;
// counting DISTINCT ON (address) collapses multiple snapshot rows per epoch
// down to each address's latest observed status, matching the precedent in
// services/consensus-war-room.ts's getReadiness() and
// app/api/v1/consensus/epoch-status/route.ts's masternode readiness calc.
export const PARTICIPATION_QUERY = `
  SELECT COUNT(*) AS active_validators
  FROM (
    SELECT DISTINCT ON (address) address, status
    FROM skynet.masternode_snapshots
    WHERE chain_id = 50 AND epoch = $1
    ORDER BY address, collected_at DESC
  ) current_set
  WHERE status = 'active'
`;

// #850 (post-review correction): skynet.gap_blocks is a documented
// KNOWN_PRE_EXISTING_GAPS table in __tests__/lib/table-writer-guard.test.ts —
// nothing anywhere in the repo (no .ts, .go, or .sql) has ever inserted a row
// into it. `COUNT(*) ... WHERE detected_at > NOW() - INTERVAL '1 hour'`
// returning 0 is therefore indistinguishable from "genuinely zero gaps this
// hour" by looking at the windowed count alone — the original version of
// this fix made exactly that mistake, converting #850's "absent data read as
// failure" into its mirror image, "absent data read as perfection" (a
// misleading green instead of a misleading red).
//
// This checks whether the table has EVER held a single row, independent of
// any time window: if it hasn't, no writer has ever run and gapRate must be
// unmeasured, no matter what the windowed COUNT(*) says. If it has (once a
// real writer lands and inserts even one row), an empty *window* on an
// otherwise-populated table is a legitimate "no gaps recently" and stays
// measured — no code change needed when the writer ships.
export const GAP_BLOCKS_EVER_RECORDED_QUERY = `
  SELECT EXISTS (SELECT 1 FROM skynet.gap_blocks) AS has_ever_recorded
`;

// #882: skynet.consensus_health is *also* a documented KNOWN_PRE_EXISTING_GAPS
// table (__tests__/lib/table-writer-guard.test.ts) — nothing anywhere in the
// repo has ever written a row to it, so the trend/history section was always
// computed off zero data points and the route defaulted `trend` to a
// hardcoded { direction: 'stable', change: 0 } — the same absent-data-read-
// as-healthy shape #850 fixed for participation/qcValidity/gapRate, just
// missed for trend. Same fix, same reasoning as GAP_BLOCKS_EVER_RECORDED_QUERY
// above: check whether the table has EVER held a row, independent of any
// time window, so "no history yet" (no writer) can be told apart from
// "genuinely flat score over the window" once a real writer lands.
export const CONSENSUS_HEALTH_EVER_RECORDED_QUERY = `
  SELECT EXISTS (SELECT 1 FROM skynet.consensus_health) AS has_ever_recorded
`;

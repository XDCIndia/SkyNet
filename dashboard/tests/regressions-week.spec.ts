/**
 * regressions-week.spec.ts — #893, second regression pack.
 *
 * tests/regressions.spec.ts already pins the July UX bugs (all state-over-
 * time/composition defects a unit test could, in principle, have caught with
 * enough plumbing). The four bugs this file pins are a different class
 * entirely: each one shipped and lived in production for a while because it
 * was a WRONG BUT PLAUSIBLE answer, not a crash — and every one of them, the
 * vitest tier structurally could not have caught, because vitest mocks
 * `lib/db` (see __tests__/lib/*.test.ts) while the actual bug lived in the
 * SQL itself or in what a migrated schema actually contains:
 *
 *   - GET /api/v1/alerts/history selected from the wrong table (a narrow
 *     notification-delivery log with none of the columns the route assumed)
 *     and 500'd on every request for its entire existence (#1002). A mocked
 *     `queryAll` returns whatever the test tells it to; it cannot notice the
 *     FROM clause names a table that doesn't have `severity`/`title`/etc.
 *   - GET /api/v1/stats/node-advancement's query is the ONE signal that
 *     tells an actually-importing-millions-of-blocks node apart from a truly
 *     stalled one (#954 R1) — a mocked resolver can return any shape asked
 *     of it, so it cannot catch a GROUP BY that quietly computes the wrong
 *     window or bucket count against real time-series rows.
 *   - GET /api/nodes ran an unbounded `DISTINCT ON` over node_metrics (34M+
 *     rows) and 500'd at exactly the 30s statement timeout under load. A
 *     mocked query returns instantly regardless of what WHERE clause the
 *     real SQL does or doesn't have.
 *   - Chain 747's XDPoS panel showed the mainnet-inherited registry default
 *     "73 of 108" for a chain whose real observed validator set is 4 (#935)
 *     — fixed by preferring an OBSERVED quorum (distinct block producers in
 *     skynet.stats_blocks) over the registry fallback. That preference order
 *     is only exercisable against real seeded rows in that table.
 *
 * Each test below seeds the minimum real rows needed (via
 * tests/e2e-support/fixtures-db.ts) directly into this run's disposable
 * database, then asserts on the RESPONSE CONTENT — never just "not a 500" —
 * because a spec that only checks the status code would have caught at most
 * two of these four bugs (#1002 and the /api/nodes timeout both happen to
 * also be reachable via status code; the node-advancement and quorum bugs
 * never touched the status code at all — both returned a confident, wrong
 * 200).
 *
 * Fixture chain ids used below (900001+) are picked to avoid any collision
 * with real XDC chain ids in lib/chains.ts's REGISTRY (50, 51, 5151, …) or
 * with chain 747 (used deliberately in the quorum test, since #935's
 * observed-producer fallback is chain-747-shaped by name in the issue this
 * file is closing). None of these fixture chains have a configured RPC, so
 * no test here makes a real network call.
 *
 * Run: npm run e2e -- tests/regressions-week.spec.ts
 */

import { test, expect } from '@playwright/test';
import {
  upsertFixtureNode,
  insertFixtureMetric,
  insertFixtureAlert,
  insertFixtureBlock,
} from './e2e-support/fixtures-db';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3005';

/** First configured API key — the same shared secret run-e2e.ts passes as
 *  API_KEYS to both the app (webServer.env) and this test process (spawn
 *  env), so this is never a hardcoded secret, just the harness's own key. */
function apiKey(): string {
  const raw = process.env.API_KEYS ?? '';
  const key = raw.split(',').map((k) => k.trim()).find(Boolean);
  if (!key) throw new Error('API_KEYS is not set in this test process — expected npm run e2e to set it.');
  return key;
}

test.describe('regression pack — bugs shipped and fixed this week (#893)', () => {
  test('GET /api/v1/alerts/history returns the real alert row, not a 500 from a wrong FROM clause (#1002)', async ({
    request,
  }) => {
    const nodeId = await upsertFixtureNode({
      name: 'e2e-alerts-history-node',
      chainId: 900001,
    });
    // node_name deliberately left null — exercises the #1002 fix's
    // COALESCE(a.node_name, n.name) join, not just a denormalised copy.
    const title = `E2E fixture alert ${Date.now()}`;
    await insertFixtureAlert({
      nodeId,
      nodeName: null,
      severity: 'critical',
      title,
      status: 'active',
    });

    const response = await request.get(`${BASE_URL}/api/v1/alerts/history?limit=50`);
    expect(response.status(), 'must not 500 — pre-#1002 this route 500\'d on every request').toBe(200);

    const body = await response.json();
    expect(body.success).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);

    const row = body.data.find((r: any) => r.title === title);
    expect(row, `seeded alert "${title}" must be present in the response`).toBeTruthy();
    // The content assertions #1002 actually needed: real columns from
    // skynet.alerts (not the old alert_history table's unrelated shape),
    // the node name resolved via the join (not left null), and the public
    // 'firing' vocabulary translated from the DB's 'active'.
    expect(row.nodeName).toBe('e2e-alerts-history-node');
    expect(row.severity).toBe('critical');
    expect(row.status).toBe('firing');
    expect(row.firedAt).toBeTruthy();
  });

  test('GET /api/v1/stats/node-advancement reports the real per-node import rate from node_metrics (#954 R1 root cause)', async ({
    request,
  }) => {
    // #954 R1's bug report was falsified by exactly this query: nodes that
    // were actually importing millions of blocks/hour were described as
    // "not importing" because nothing measured their own advancement. Seed
    // 9 samples 15 minutes apart (MIN_BASELINE_BUCKETS=8 in
    // lib/stats-underperformance.ts) so bucketCount clears the client's own
    // threshold, and assert the route's arithmetic against real, known rows
    // — not a mocked resolver standing in for skynet.node_metrics.
    const chainId = 900002;
    const nodeId = await upsertFixtureNode({ name: 'e2e-advancement-node', chainId });

    const BASE_HEIGHT = 10_000_000;
    const STEP = 500;
    const SAMPLES = 9; // 8 intervals * 15 min = 120 min window
    for (let i = 0; i < SAMPLES; i++) {
      const minutesAgo = i * 15; // i=0 is "now" (newest), i=SAMPLES-1 is oldest
      const height = BASE_HEIGHT + (SAMPLES - 1 - i) * STEP;
      await insertFixtureMetric({ nodeId, blockHeight: height, collectedAtMinutesAgo: minutesAgo });
    }

    const response = await request.get(`${BASE_URL}/api/v1/stats/node-advancement?chainIds=${chainId}`);
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);

    const entry = body.data.advancement['e2e-advancement-node'];
    expect(entry, 'the seeded node must have an advancement entry').toBeTruthy();
    expect(entry.bucketCount).toBeGreaterThanOrEqual(8);
    // Exact: (SAMPLES-1)*STEP blocks gained between the oldest and newest sample.
    expect(entry.deltaBlocks).toBe((SAMPLES - 1) * STEP);
    // ~120 minutes = 7200s; allow a little slack for real insert-time drift
    // between the sequential seed statements above, not for anything the
    // route itself is imprecise about.
    expect(entry.windowSeconds).toBeGreaterThan(7100);
    expect(entry.windowSeconds).toBeLessThan(7300);
  });

  test('chain 747 reports the observed 4-validator quorum ("3 of 4"), not the mainnet-inherited "73 of 108" — API and UI (#935)', async ({
    request,
    page,
  }) => {
    // Chain 747 has no lib/chains.ts REGISTRY entry, so before #935 the panel
    // fell all the way to fallbackConfig()'s copy of mainnet's quorum/
    // masternodeCount (73/108) — a real chain (4 validators) rendering
    // another chain's numbers. #935's fix: derive quorum from DISTINCT
    // observed block producers in skynet.stats_blocks when no RPC is
    // configured (chain 747 has none). Seed exactly 4 distinct producers,
    // then check BOTH the API contract and the rendered panel text — one
    // seed, two assertions, deliberately not two separate tests: this route
    // caches per-chain activity for 60s (lib/observed-chain-activity.ts's
    // withCacheMem), so a second test seeding more chain-747 rows later in
    // the same run would either double-count (cache expired) or silently
    // read the first test's cached, now-stale answer (cache still warm) —
    // both are test-order-dependent traps, not a real assertion. One test,
    // one seed, avoids the question entirely.
    const chainId = 747;
    // Four distinct, well-formed (but fake) producer addresses — length and
    // shape only matter insofar as deriveObservedProducerSet requires a
    // non-empty, non-zero-address string (lib/xdpos-panel.ts's
    // isZeroAddress check); it does no further validation.
    const miners = ['1', '2', '3', '4'].map((d) => `0x${d.repeat(39)}a`);
    for (let n = 1; n <= 20; n++) {
      await insertFixtureBlock({ chainId, number: n, miner: miners[(n - 1) % miners.length]! });
    }

    const response = await request.get(`${BASE_URL}/api/v1/stats/xdpos-panel?chainId=${chainId}`);
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);

    expect(body.data.liveQuorum).toBeNull(); // chain 747 has no configured RPC — tier 1 never applies
    expect(body.data.observedProducers?.measured).toBe(true);
    expect(body.data.observedProducers.value.producers.length).toBe(4);
    expect(body.data.observedProducers.value.quorum).toBe(3); // floor(2*4/3)+1

    // The actual regression this pins: NEVER the mainnet-shaped default.
    expect(body.data.observedProducers.value.quorum).not.toBe(73);
    expect(body.data.observedProducers.value.producers.length).not.toBe(108);

    // Same fixture data, now through the real UI (XdposConsensusPanel via
    // /stats?net=747) — the actual regression a viewer would have seen.
    await page.goto(`${BASE_URL}/stats?net=${chainId}`, { waitUntil: 'networkidle', timeout: 30_000 });
    await expect(page.getByText('3 of 4', { exact: false }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('73 of 108', { exact: false })).toHaveCount(0);
  });

  test('GET /api/nodes deduplicates to each node\'s freshest metric within the 5-minute bound, never a stale duplicate (unbounded DISTINCT ON regression)', async ({
    request,
  }) => {
    // The shipped bug: an unbounded DISTINCT ON over node_metrics (34.4M
    // rows) 500'd at exactly the 30s statement timeout. The fix bounds the
    // scan to collected_at > NOW() - 5 minutes AND picks the latest row per
    // node. This test can't reproduce the timeout at e2e scale (that needs
    // the real row count), but it DOES pin the correctness half of the fix
    // that a timeout-focused fix could easily break again: a stale metric
    // outside the bound must never appear instead of (or duplicated
    // alongside) the fresh one.
    const nodeName = 'e2e-nodes-dedup-node';
    const nodeId = await upsertFixtureNode({ name: nodeName, chainId: 900501 });
    await insertFixtureMetric({ nodeId, blockHeight: 100, collectedAtMinutesAgo: 20 }); // outside the 5-min bound
    await insertFixtureMetric({ nodeId, blockHeight: 200, collectedAtMinutesAgo: 0.5 }); // inside it — the real "latest"

    const response = await request.get(`${BASE_URL}/api/nodes`, {
      headers: { Authorization: `Bearer ${apiKey()}` },
    });
    expect(response.status()).toBe(200);
    const body = await response.json();

    const matches = (body.nodes as any[]).filter((n) => n.name === nodeName);
    expect(matches, 'DISTINCT ON (node_id) must yield exactly one row per node').toHaveLength(1);
    // block_height is BIGINT — node-pg returns it as a string to avoid
    // precision loss, so compare numerically rather than assuming either shape.
    expect(Number(matches[0].block_height)).toBe(200); // the fresh sample, never the stale 100
  });
});

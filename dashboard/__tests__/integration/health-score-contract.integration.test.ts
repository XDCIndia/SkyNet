/**
 * #884 — empty-DB contract check for GET /api/v1/consensus/health-score.
 *
 * This is the direct regression guard for #850/#882: the route must report
 * `null`/`measured: false`/`status: 'unknown'` for components with no real
 * writer, never a fabricated 100 (or 0) computed off zero rows. A mocked
 * `queryOne`/`queryAll` unit test can assert the route "handles an empty
 * result set" by handing it `{ rows: [] }` — but that only proves the route
 * doesn't crash on a shape the test author already imagined. It cannot prove
 * the route's own SQL (COUNT/AVG over real tables, real column names, a real
 * `has_ever_recorded` EXISTS query) is valid against the schema migrations
 * actually produce, or that the empty-DB branch really is unreachable-except-
 * when-genuinely-empty. This test runs the real route against the
 * disposable, head-migrated, and (for the consensus tables it reads)
 * genuinely empty database.
 *
 * skynet.masternode_snapshots / qc_metrics / gap_blocks / consensus_health
 * are never written to by any other file in this tier. skynet.node_metrics
 * IS written to by heartbeat.integration.test.ts (on the same shared
 * database) — and services/consensus-war-room.ts's getEpochState() derives
 * "current epoch" from the latest node_metrics row, not from
 * masternode_snapshots. Since file order across this tier's test files is
 * not a contract this suite wants to depend on, `beforeAll` below clears
 * every table these two routes read before asserting emptiness-driven
 * behavior. That's safe for every OTHER file in this tier: heartbeat's own
 * assertions scope to the specific node_id it just created and complete
 * within its own test before this file's `beforeAll` could run (this tier
 * runs one file at a time — see vitest.integration.config.ts's
 * `fileParallelism: false`), so clearing accumulated rows here never
 * invalidates an already-finished assertion elsewhere.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { GET as healthScoreGet } from '@/app/api/v1/consensus/health-score/route';
import { GET as warRoomGet } from '@/app/api/v1/consensus/war-room/route';
import { query } from '@/lib/db';
import { jsonRequest } from './setup/request';

beforeAll(async () => {
  await query('DELETE FROM skynet.node_metrics');
  await query('DELETE FROM skynet.masternode_snapshots');
  await query('DELETE FROM skynet.qc_metrics');
  await query('DELETE FROM skynet.gap_blocks');
  await query('DELETE FROM skynet.consensus_health');
});

describe('GET /api/v1/consensus/health-score against an empty-but-real schema (#884, guards #850/#882)', () => {
  it('returns 200, not 500, with every unmeasured component reporting null — never a fabricated score', async () => {
    const req = jsonRequest('GET', 'http://localhost/api/v1/consensus/health-score');
    const res = await healthScoreGet(req);

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.success).toBe(true);
    const body = payload.data;

    expect(body.components.participation.measured).toBe(false);
    expect(body.components.participation.score).toBeNull();
    expect(body.components.qcValidity.measured).toBe(false);
    expect(body.components.qcValidity.score).toBeNull();
    expect(body.components.gapRate.measured).toBe(false);
    expect(body.components.gapRate.score).toBeNull();

    // #850's exact failure mode: overallScore must not silently become 0 or
    // 100 when every component is unmeasured.
    expect(body.overallScore).toBeNull();
    expect(body.status).toBe('unknown');
    expect(body.measuredWeight).toBe(0);

    // #882's exact failure mode: trend must not default to a fabricated
    // "stable" off zero data points.
    expect(body.trend.measured).toBe(false);
    expect(body.trend.direction).toBeNull();
  });
});

describe('GET /api/v1/consensus/war-room against an empty-but-real schema (#884, guards #896)', () => {
  it('degrades honestly (404, "no data yet") rather than 500 or a fabricated stable/healthy read', async () => {
    const res = await warRoomGet();

    // getWarRoomState() returns null when skynet.masternode_snapshots has no
    // rows (services/consensus-war-room.ts), and the route's OWN contract
    // for that is an explicit 404 + "No consensus data available yet." —
    // never a 200 with fabricated data, and never a 500. This is the same
    // "unmeasured, not fabricated" discipline as health-score above,
    // expressed as an HTTP status instead of a `measured: false` field: this
    // test pins that real contract, verified against a real, empty schema.
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(typeof body.error).toBe('string');
  });
});

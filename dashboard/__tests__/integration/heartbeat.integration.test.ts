/**
 * #884 — real-Postgres coverage for the heartbeat write path.
 *
 * Seeds the highest-value case named in the issue: "a heartbeat insert with
 * the real column set." POST /api/v1/nodes/[id]/heartbeat's node_metrics
 * INSERT lists 26 columns by name (see the route source) — a mocked
 * `mockQuery.mockResolvedValue({ rows: [] })` unit test proves the route
 * calls query() with SOME string; it cannot prove that string is valid SQL
 * against the real skynet.node_metrics table, that every column named
 * exists, or that a NOT NULL constraint elsewhere in the same request
 * (skynet.peer_snapshots.peer_enode — the literal #837 column) is actually
 * satisfied by what the route sends. This file runs the real route handler
 * against the disposable, head-migrated database and checks the rows that
 * land.
 *
 * Nodes below are pre-registered directly (matching the normal
 * register-then-heartbeat lifecycle almost every real fleet node follows)
 * rather than relying on this route's own auto-create-by-name branch — see
 * the last test in this file for why.
 */

import { describe, it, expect } from 'vitest';
import { POST as heartbeatPost } from '@/app/api/v1/nodes/[id]/heartbeat/route';
import { query } from '@/lib/db';
import { jsonRequest } from './setup/request';

function uniqueNodeName(label: string): string {
  return `itest-hb-${label}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

async function postHeartbeat(nodeId: string, body: Record<string, unknown>) {
  const req = jsonRequest('POST', `http://localhost/api/v1/nodes/${nodeId}/heartbeat`, { body });
  return heartbeatPost(req, { params: Promise.resolve({ id: nodeId }) });
}

/** Register a node the way /api/v1/nodes (registration) does, satisfying every NOT NULL column. */
async function registerNode(name: string): Promise<string> {
  const row = await query<{ id: string }>(
    `INSERT INTO skynet.nodes (name, host, role, network, status, is_active)
     VALUES ($1, 'itest-host', 'fullnode', 'mainnet', 'active', true)
     RETURNING id`,
    [name]
  );
  return row.rows[0]!.id;
}

describe('POST /api/v1/nodes/[id]/heartbeat against a real, fully-migrated schema (#884)', () => {
  it('writes a real node_metrics row with the full column set for an already-registered node', async () => {
    const nodeName = uniqueNodeName('basic');
    const nodeId = await registerNode(nodeName);

    const res = await postHeartbeat(nodeId, {
      clientType: 'geth',
      network: 'mainnet',
      blockHeight: 91234567,
      peerCount: 12,
      isSyncing: false,
      version: 'geth-xdc/v1.0.0',
      system: {
        cpuPercent: 12.5,
        memoryPercent: 40.2,
        diskPercent: 55.1,
        diskUsedGb: 100,
        diskTotalGb: 500,
      },
    });

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.success).toBe(true);

    const metricsRow = await query(
      `SELECT block_height, peer_count, is_syncing, client_type, cpu_percent, memory_percent
         FROM skynet.node_metrics WHERE node_id = $1 ORDER BY collected_at DESC LIMIT 1`,
      [nodeId]
    );
    expect(metricsRow.rows).toHaveLength(1);
    expect(Number(metricsRow.rows[0].block_height)).toBe(91234567);
    expect(metricsRow.rows[0].peer_count).toBe(12);
    expect(metricsRow.rows[0].client_type).toBe('geth');
  });

  it('lands a peer_snapshots row even when the agent omits enode — the #837 NOT NULL class', async () => {
    const nodeName = uniqueNodeName('peers');
    const nodeId = await registerNode(nodeName);

    const res = await postHeartbeat(nodeId, {
      clientType: 'geth',
      network: 'mainnet',
      blockHeight: 1,
      peerCount: 1,
      peerDetails: {
        // Deliberately no `enode` field on this peer — peer_snapshots.peer_enode
        // is NOT NULL with no default (migration 001). Before #837's fix, the
        // route's INSERT omitted the column entirely and Postgres rejected
        // every row with "null value in column peer_enode violates not-null
        // constraint" — caught by the route's own try/catch (non-fatal by
        // design) and NEVER visible to a mocked unit test, since a mocked
        // query() has no NOT NULL constraint to violate in the first place.
        peers: [{ ip: '203.0.113.5', client: 'geth', clientVersion: '1.0.0' }],
        diversity: { geth: 1 },
      },
    });

    expect(res.status).toBe(200);

    const peerRows = await query(
      `SELECT peer_enode, remote_ip FROM skynet.peer_snapshots WHERE node_id = $1`,
      [nodeId]
    );
    expect(peerRows.rows).toHaveLength(1);
    expect(peerRows.rows[0].peer_enode).toBeTruthy();
    expect(peerRows.rows[0].remote_ip).toBe('203.0.113.5');
  });

  it('rejects a heartbeat missing required fields with 400, not a DB error', async () => {
    const nodeId = uniqueNodeName('invalid');
    const res = await postHeartbeat(nodeId, {});
    expect(res.status).toBe(400);
  });

  // ───────────────────────────────────────────────────────────────────────
  // #904 — was pinned with `test.fails` after this tier (#884) discovered
  // that a heartbeat for a NAME-based nodeId with no existing skynet.nodes
  // row took the auto-create branch (route.ts, INSERT INTO skynet.nodes
  // inside the `if (nodeResult.rows.length === 0)` block) and omitted
  // `host`/`role`, both NOT NULL with no default (migration 001) — role
  // additionally has a CHECK constraint. Against a real schema this threw
  // "null value in column host of relation nodes violates not-null
  // constraint" every single time, caught by the route's outer catch and
  // returned as a 500.
  //
  // Fixed by supplying host='' and role='fullnode' on that INSERT, matching
  // the sibling bulk route (app/api/v1/nodes/heartbeat/route.ts, ~line 297)
  // and lib/ethstats-ingest.ts's existing convention for discovered rows.
  // This is exactly the incident class #884 describes: a mocked `mockQuery`
  // unit test cannot see a NOT NULL/CHECK constraint that doesn't exist in
  // the mock, so this had apparently never been caught. The `test.fails`
  // pin is removed now that the route is fixed — this runs as a normal
  // assertion so a regression here fails the suite again.
  // ───────────────────────────────────────────────────────────────────────
  it('auto-creates a node by name on a real schema (host/role NOT NULL satisfied — #904)', async () => {
    const nodeName = uniqueNodeName('autocreate');
    const res = await postHeartbeat(nodeName, {
      clientType: 'geth',
      network: 'mainnet',
      blockHeight: 1,
      peerCount: 0,
    });
    expect(res.status).toBe(200);

    const nodeRow = await query(
      `SELECT host, role, name, network FROM skynet.nodes WHERE name = $1`,
      [nodeName]
    );
    expect(nodeRow.rows).toHaveLength(1);
    expect(nodeRow.rows[0].host).toBe('');
    expect(nodeRow.rows[0].role).toBe('fullnode');
  });
});

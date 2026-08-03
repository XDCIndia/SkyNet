/**
 * tests/e2e-support/fixtures-db.ts — #893 regression-pack fixture seeding.
 *
 * Why this exists: the July/August bugs #893 asks this pack to encode
 * (alerts/history's wrong FROM table, the unbounded-DISTINCT-ON timeouts,
 * chain 747's false quorum, the drill-in client-diversity regression) are
 * ALL bugs that only reproduce against a real, migrated Postgres schema —
 * the vitest tier mocks `lib/db` and so structurally cannot catch a query
 * that selects a column/table that doesn't exist, or a join that silently
 * returns the wrong row. `npm run e2e` (#999 Phase 0) already gives every
 * spec a real, disposable, migrated database — this module is the seeding
 * half: small, targeted fixture rows written directly against
 * `skynet.nodes`/`node_metrics`/`alerts`/`stats_blocks` so a spec can assert
 * on real content instead of "did this 500".
 *
 * Deliberately seeds from WITHIN the spec's `test.beforeAll`, not from
 * `run-e2e.ts` before the app builds: a from-scratch `next build` on this
 * shared host is documented (playwright.config.ts) at up to ~9.5 minutes,
 * and several of these fixtures need `last_seen`/`collected_at` to be
 * genuinely recent (the 5-minute "active" window `skynet.v_stats_nodes`
 * applies, RT-SERVER-2's freshness filters) AT THE MOMENT THE PAGE LOADS —
 * seeding them minutes earlier, before the build even finishes, would make
 * "is this fresh" a race against build time instead of a deterministic
 * fact. Connecting here, in the test process, right before navigation,
 * removes that race entirely.
 *
 * Safety: every insert in this module targets `skynet.*` tables on
 * whatever `DATABASE_URL` this test process was started with — the SAME
 * disposable `skynet_itest_*` database `tests/e2e-support/safety-guard.ts`
 * already validated for the whole run (run-e2e.ts creates it, the config's
 * module-scope guard refuses to start otherwise, run-e2e.ts drops it after).
 * `assertDisposable` is re-checked here too, as a second, independent belt —
 * this module must never be copy-pasted into a context pointed at the live
 * `skynet` database.
 */

import { Pool } from 'pg';
import { assertDisposable } from '../../__tests__/integration/setup/pg-admin';

let pool: Pool | null = null;

function requireDisposableDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is not set — fixtures-db.ts must only run under `npm run e2e`.');
  }
  const parsed = new URL(url);
  const dbName = parsed.pathname.replace(/^\//, '');
  // Throws loudly if this is ever pointed at anything but a
  // `skynet_itest_*` database — see the module header.
  assertDisposable(dbName);
  return url;
}

/** Lazily-created singleton pool against this run's disposable database. */
export function getFixturesPool(): Pool {
  if (!pool) {
    pool = new Pool({ connectionString: requireDisposableDatabaseUrl(), max: 4 });
  }
  return pool;
}

export interface FixtureNodeInput {
  name: string;
  chainId: number;
  network?: string;
  role?: 'masternode' | 'fullnode' | 'archive' | 'rpc';
  clientType?: string | null;
  blockHeight?: number | null;
  peerCount?: number | null;
  isActive?: boolean;
  /** Minutes-ago offset for last_seen/last_heartbeat; 0 = now(). */
  lastSeenMinutesAgo?: number;
}

/** Insert (or update, if this exact name+chain already exists) one fixture node. Returns its id. */
export async function upsertFixtureNode(input: FixtureNodeInput): Promise<string> {
  const db = getFixturesPool();
  const {
    name,
    chainId,
    network = `e2e-fixture-${chainId}`,
    role = 'fullnode',
    clientType = null,
    blockHeight = null,
    peerCount = null,
    isActive = true,
    lastSeenMinutesAgo = 0,
  } = input;

  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO skynet.nodes
       (name, host, role, is_active, status, last_heartbeat, last_seen,
        block_height, peer_count, client_type, network, chain_id)
     VALUES
       ($1, '203.0.113.99', $2, $3, 'healthy',
        NOW() - ($4 || ' minutes')::interval, NOW() - ($4 || ' minutes')::interval,
        $5, $6, $7, $8, $9)
     ON CONFLICT (name, chain_id) DO UPDATE SET
       is_active = EXCLUDED.is_active,
       last_heartbeat = EXCLUDED.last_heartbeat,
       last_seen = EXCLUDED.last_seen,
       block_height = EXCLUDED.block_height,
       peer_count = EXCLUDED.peer_count,
       client_type = EXCLUDED.client_type,
       network = EXCLUDED.network
     RETURNING id`,
    [name, role, isActive, String(lastSeenMinutesAgo), blockHeight, peerCount, clientType, network, chainId]
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`upsertFixtureNode: insert of "${name}" (chain ${chainId}) returned no id`);
  return id;
}

export interface FixtureMetricInput {
  nodeId: string;
  blockHeight: number;
  /** Minutes-ago offset for collected_at; 0 = now(). May be fractional. */
  collectedAtMinutesAgo: number;
  peerCount?: number | null;
}

/** Insert one skynet.node_metrics row at an explicit past collected_at. */
export async function insertFixtureMetric(input: FixtureMetricInput): Promise<void> {
  const db = getFixturesPool();
  await db.query(
    `INSERT INTO skynet.node_metrics (node_id, block_height, peer_count, collected_at)
     VALUES ($1, $2, $3, NOW() - ($4 || ' minutes')::interval)`,
    [input.nodeId, input.blockHeight, input.peerCount ?? null, String(input.collectedAtMinutesAgo)]
  );
}

export interface FixtureAlertInput {
  nodeId?: string | null;
  /** Denormalised snapshot name on the alert row itself — leave undefined to
   *  exercise the #1002 join-to-skynet.nodes fallback (COALESCE(a.node_name, n.name)). */
  nodeName?: string | null;
  severity?: 'critical' | 'warning' | 'info';
  title: string;
  status?: 'active' | 'acknowledged' | 'resolved';
}

/** Insert one skynet.alerts row. Returns its id. */
export async function insertFixtureAlert(input: FixtureAlertInput): Promise<number> {
  const db = getFixturesPool();
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO skynet.alerts (node_id, node_name, severity, title, status, message, triggered_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     RETURNING id`,
    [
      input.nodeId ?? null,
      input.nodeName ?? null,
      input.severity ?? 'warning',
      input.title,
      input.status ?? 'active',
      `${input.title} — seeded by tests/e2e-support/fixtures-db.ts`,
    ]
  );
  const id = rows[0]?.id;
  if (id == null) throw new Error('insertFixtureAlert: insert returned no id');
  return id;
}

export interface FixtureBlockInput {
  chainId: number;
  number: number;
  miner: string;
  /** Minutes-ago offset for block_ts; 0 = now(). */
  blockTsMinutesAgo?: number;
}

/** Insert one skynet.stats_blocks row. Idempotent on (chain_id, hash). */
export async function insertFixtureBlock(input: FixtureBlockInput): Promise<void> {
  const db = getFixturesPool();
  // hash must be unique per (chain_id, hash) — derive a stable, valid-looking
  // 32-byte hex hash from chainId+number so repeated runs within the same
  // disposable DB (there is only ever one per run, but idempotency costs
  // nothing) never collide.
  const hash = '0x' + `${input.chainId}${input.number}`.padStart(64, '0').slice(-64);
  await db.query(
    `INSERT INTO skynet.stats_blocks (chain_id, number, hash, miner, block_ts)
     VALUES ($1, $2, $3, $4, NOW() - ($5 || ' minutes')::interval)
     ON CONFLICT (chain_id, hash) DO NOTHING`,
    [input.chainId, input.number, hash, input.miner, String(input.blockTsMinutesAgo ?? 0)]
  );
}

/** Closes the shared pool. Call from a global teardown if one is ever added;
 *  today the disposable database itself is dropped by run-e2e.ts after the
 *  whole Playwright process exits, so leaving this pool open for the
 *  process lifetime is fine (matches every other test-tier pg.Pool in this
 *  repo — see __tests__/integration/setup/*). */
export async function closeFixturesPool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

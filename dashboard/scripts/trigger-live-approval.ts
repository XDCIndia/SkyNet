import { handleAlertFired, tickRunbooks, setRunbookState } from '../services/runbook-engine';
import { query, queryOne } from '../lib/db';

const NODE_ID = '83492d4d-3d9d-433c-8f63-49e91c26c111'; // sandbox-mainnet-healthy-01
const NODE_NAME = 'sandbox-mainnet-healthy-01';

async function main() {
  const rb = await queryOne<{ id: string; mode: string }>(
    `SELECT id, mode FROM skynet.runbooks WHERE slug = 'sync-stall-recovery'`
  );
  if (rb && rb.mode !== 'live') {
    await setRunbookState(rb.id, { mode: 'live' });
    console.log('sync-stall-recovery -> live');
  }

  await handleAlertFired({
    alertId: Date.now() % 100000,
    ruleType: 'sync_stall',
    nodeId: NODE_ID,
    nodeName: NODE_NAME,
    title: `Sync stall on ${NODE_NAME}`,
  });

  const run = await queryOne<{ id: string; status: string }>(
    `SELECT id, status FROM skynet.runbook_runs
     WHERE node_id = $1 AND status IN ('running','awaiting_approval')
     ORDER BY started_at DESC LIMIT 1`,
    [NODE_ID]
  );
  console.log('run created:', run?.status);

  await query(`UPDATE skynet.runbook_runs SET next_wake_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [run!.id]);
  await tickRunbooks();

  const after = await queryOne<{ status: string; pending_action: string | null }>(
    `SELECT status, pending_action FROM skynet.runbook_runs WHERE id = $1`, [run!.id]
  );
  console.log('final state:', JSON.stringify(after));
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });

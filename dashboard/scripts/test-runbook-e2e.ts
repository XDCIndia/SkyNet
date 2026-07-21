/**
 * End-to-end runbook engine test (dev only).
 * Simulates a sync_stall alert on the apothem syncing node and walks the run
 * through its full lifecycle, then tests the live approval flow.
 */
import {
  handleAlertFired,
  tickRunbooks,
  listRuns,
  seedRunbookTemplates,
  setRunbookState,
  approveRun,
} from '../services/runbook-engine';
import { query, queryOne } from '../lib/db';

const NODE_ID = 'a6e3590e-cda1-433d-a4ad-153ef93e660e'; // sandbox-apothem-syncing-01

async function main() {
  console.log('--- seed');
  await seedRunbookTemplates();

  console.log('--- fire sync_stall alert (dry-run expected)');
  await handleAlertFired({
    alertId: 9001,
    ruleType: 'sync_stall',
    nodeId: NODE_ID,
    nodeName: 'sandbox-apothem-syncing-01',
    title: 'Sync stall on sandbox-apothem-syncing-01',
  });

  let runs = await listRuns(5);
  let run = runs.find((r: any) => r.node_id === NODE_ID);
  console.log('run status:', run?.status, '| mode:', run?.mode);
  console.log('log entries:', JSON.stringify(run?.log, null, 1));

  if (!run) {
    console.log('NO RUN CREATED — check trigger matching');
    process.exit(1);
  }

  console.log('--- fast-forward wait + tick');
  await query(`UPDATE skynet.runbook_runs SET next_wake_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [run.id]);
  await tickRunbooks();

  runs = await listRuns(5);
  run = runs.find((r: any) => r.id === run.id);
  console.log('after tick status:', run?.status);
  console.log('final log:', JSON.stringify(run?.log?.map((l: any) => `${l.action}:${l.result}${l.simulated ? ' (sim)' : ''}`)));

  // ── Live mode approval flow ──
  console.log('--- switch sync-stall-recovery to live');
  const rb = await queryOne<{ id: string }>(`SELECT id FROM skynet.runbooks WHERE slug = 'sync-stall-recovery'`);
  await setRunbookState(rb!.id, { mode: 'live' });

  console.log('--- fire second alert (live expected)');
  await handleAlertFired({
    alertId: 9002,
    ruleType: 'sync_stall',
    nodeId: '65e81892-e35d-46b3-90b3-2897e8eba41e', // sandbox-mainnet-healthy-02
    nodeName: 'sandbox-mainnet-healthy-02',
    title: 'Sync stall on sandbox-mainnet-healthy-02',
  });

  runs = await listRuns(5);
  const liveRun = runs.find((r: any) => r.node_name === 'sandbox-mainnet-healthy-02' && r.status !== 'completed');
  console.log('live run status:', liveRun?.status, '| pending:', liveRun?.pending_action);

  if (liveRun?.status === 'awaiting_approval') {
    console.log('--- approve restart');
    const res = await approveRun(liveRun.id, 'test-operator');
    console.log('approve result:', JSON.stringify(res));
    const cmd = await queryOne(`SELECT command, status FROM skynet.command_queue WHERE node_id = $1 ORDER BY created_at DESC LIMIT 1`, [liveRun.node_id]);
    console.log('queued command:', JSON.stringify(cmd));
  }

  process.exit(0);
}

main().catch((e) => {
  console.error('TEST FAILED:', e);
  process.exit(1);
});

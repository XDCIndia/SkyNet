/**
 * Auto-Runbook Engine with Human-in-the-Loop
 *
 * Wires the alert engine to the command queue:
 *   alert fires → matching active runbook starts → safe steps run
 *   automatically (run_diagnostic, wait, recheck) → destructive steps
 *   (restart) pause for operator approval with a timeout.
 *
 * Safety model:
 *   - Every runbook starts in 'dry-run' mode: the full flow executes but all
 *     actions are only LOGGED (simulated: true). Nothing touches the node.
 *   - Switching to 'live' is an explicit operator action.
 *   - One active run per (node, trigger) — enforced by a partial unique index.
 *   - Approval timeouts abort safely; every decision lands in the audit log.
 */
import { query, queryOne, queryAll, withTransaction } from '@/lib/db';
import { getDefaultTelegramBot } from '@/lib/telegram';

// ─── Types ──────────────────────────────────────────────────────────────────

export type RunbookAction = 'run_diagnostic' | 'wait' | 'recheck' | 'restart';
export type RecheckKind = 'block_advanced' | 'peers_ok' | 'node_online';

export interface RunbookStep {
  action: RunbookAction;
  params?: { minutes?: number; check?: RecheckKind };
}

export interface Runbook {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  trigger_type: string;
  mode: 'dry-run' | 'live';
  steps: RunbookStep[];
  approval_timeout_minutes: number;
  is_active: boolean;
}

export interface RunLogEntry {
  ts: string;
  step: number;
  action: string;
  result: 'ok' | 'failed' | 'skipped' | 'waiting' | 'info';
  detail: string;
  simulated?: boolean;
}

const PEER_DROP_THRESHOLD = 2;
const OFFLINE_MINUTES = 5;

// ─── Template seed ──────────────────────────────────────────────────────────

const TEMPLATES: Array<Omit<Runbook, 'id' | 'mode' | 'is_active'>> = [
  {
    slug: 'sync-stall-recovery',
    name: 'Sync Stall Recovery',
    description:
      'Block height frozen: run diagnostics, wait, re-check, and restart only with your approval.',
    trigger_type: 'sync_stall',
    steps: [
      { action: 'run_diagnostic' },
      { action: 'wait', params: { minutes: 10 } },
      { action: 'recheck', params: { check: 'block_advanced' } },
      { action: 'restart' },
    ],
    approval_timeout_minutes: 15,
  },
  {
    slug: 'peer-drop-recovery',
    name: 'Peer Drop Recovery',
    description:
      'Peer count collapsed: give the node a few minutes to recover, then restart only with your approval.',
    trigger_type: 'peer_drop',
    steps: [
      { action: 'wait', params: { minutes: 5 } },
      { action: 'recheck', params: { check: 'peers_ok' } },
      { action: 'restart' },
    ],
    approval_timeout_minutes: 15,
  },
  {
    slug: 'offline-recovery',
    name: 'Offline Recovery',
    description:
      'Node stopped heartbeating: restart only with your approval.',
    trigger_type: 'node_offline',
    steps: [{ action: 'restart' }],
    approval_timeout_minutes: 15,
  },
];

export async function seedRunbookTemplates(): Promise<void> {
  for (const t of TEMPLATES) {
    await query(
      `INSERT INTO skynet.runbooks (slug, name, description, trigger_type, mode, steps, approval_timeout_minutes)
       VALUES ($1, $2, $3, $4, 'dry-run', $5, $6)
       ON CONFLICT (slug) DO NOTHING`,
      [t.slug, t.name, t.description, t.trigger_type, JSON.stringify(t.steps), t.approval_timeout_minutes]
    );
  }
}

let _seeded = false;

/** Idempotent one-time template seed (per process). */
export async function ensureSeeded(): Promise<void> {
  if (_seeded) return;
  _seeded = true;
  try {
    await seedRunbookTemplates();
  } catch (err) {
    _seeded = false;
    console.error('[Runbook] template seed failed:', (err as Error).message);
  }
}

// ─── Run lifecycle ──────────────────────────────────────────────────────────

interface RunRow {
  id: string;
  runbook_id: string;
  node_id: string;
  node_name: string;
  trigger_type: string;
  mode: 'dry-run' | 'live';
  status: string;
  current_step: number;
  trigger_block_height: string | null;
  pending_action: string | null;
  approval_requested_at: string | null;
  log: RunLogEntry[];
  next_wake_at: string | null;
  steps?: RunbookStep[];
  approval_timeout_minutes?: number;
  runbook_name?: string;
}

function appendLog(log: RunLogEntry[], entry: RunLogEntry): RunLogEntry[] {
  return [...(Array.isArray(log) ? log : []), entry];
}

async function updateRun(
  runId: string,
  fields: Partial<{
    status: string;
    current_step: number;
    pending_action: string | null;
    approval_requested_at: string | null;
    approved_by: string | null;
    next_wake_at: string | null;
    completed_at: string | null;
    log: RunLogEntry[];
  }>
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  for (const [k, v] of Object.entries(fields)) {
    if (k === 'log') {
      sets.push(`log = $${i++}`);
      params.push(JSON.stringify(v));
    } else {
      sets.push(`${k} = $${i++}`);
      params.push(v);
    }
  }
  params.push(runId);
  await query(`UPDATE skynet.runbook_runs SET ${sets.join(', ')} WHERE id = $${i}`, params);
}

/**
 * Called by the alert engine after an alert fires.
 * Starts a runbook run if an active runbook matches the trigger and no run
 * is already active for this (node, trigger).
 */
export async function handleAlertFired(alert: {
  alertId: number;
  ruleType: string;
  nodeId: string;
  nodeName: string;
  title: string;
}): Promise<void> {
  try {
    const runbooks = await queryAll<Runbook>(
      `SELECT * FROM skynet.runbooks WHERE trigger_type = $1 AND is_active = true`,
      [alert.ruleType]
    );
    if (runbooks.length === 0) return;

    const latestMetric = await queryOne<{ block_height: string | null }>(
      `SELECT block_height FROM skynet.node_metrics
       WHERE node_id = $1 ORDER BY collected_at DESC LIMIT 1`,
      [alert.nodeId]
    );

    for (const rb of runbooks) {
      try {
        const steps = typeof rb.steps === 'string' ? JSON.parse(rb.steps) : rb.steps;
        const inserted = await queryOne<{ id: string }>(
          `INSERT INTO skynet.runbook_runs
             (runbook_id, node_id, node_name, trigger_alert_id, trigger_type, mode,
              status, current_step, trigger_block_height, log)
           VALUES ($1, $2, $3, $4, $5, $6, 'running', 0, $7, $8)
           ON CONFLICT (node_id, trigger_type)
             WHERE status IN ('running','awaiting_approval')
             DO NOTHING
           RETURNING id`,
          [
            rb.id,
            alert.nodeId,
            alert.nodeName,
            alert.alertId,
            alert.ruleType,
            rb.mode,
            latestMetric?.block_height ?? null,
            JSON.stringify([
              {
                ts: new Date().toISOString(),
                step: -1,
                action: 'trigger',
                result: 'info',
                detail: `Runbook "${rb.name}" started by alert: ${alert.title} (mode: ${rb.mode})`,
              } satisfies RunLogEntry,
            ]),
          ]
        );
        if (inserted?.id) {
          await executeRun(inserted.id);
        }
      } catch (err) {
        console.error(`[Runbook] failed to start run for ${rb.slug}:`, (err as Error).message);
      }
    }
  } catch (err) {
    console.error('[Runbook] handleAlertFired error:', (err as Error).message);
  }
}

/** Escape user/node-supplied strings before embedding in Telegram HTML. */
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Execute a run forward until it waits, needs approval, or finishes. */
async function executeRun(runId: string): Promise<void> {
  // #451 — any step failure must mark the run 'failed'; otherwise the run
  // stays 'running' forever (often with next_wake_at NULL), is never
  // resumed by tickRunbooks, and the partial unique index blocks all
  // future runs for that (node, trigger) until manual DB intervention.
  try {
    await executeRunInner(runId);
  } catch (err) {
    const message = (err as Error).message;
    console.error(`[Runbook] run ${runId} failed:`, message);
    try {
      const run = await queryOne<RunRow>(`SELECT * FROM skynet.runbook_runs WHERE id = $1`, [runId]);
      if (run && run.status === 'running') {
        const log = appendLog(run.log, {
          ts: new Date().toISOString(),
          step: run.current_step,
          action: 'error',
          result: 'failed',
          detail: `run failed with error: ${message.slice(0, 500)}`,
        });
        await updateRun(runId, {
          status: 'failed',
          next_wake_at: null,
          completed_at: new Date().toISOString(),
          log,
        });
      }
    } catch (inner) {
      console.error(`[Runbook] could not mark run ${runId} as failed:`, (inner as Error).message);
    }
  }
}

async function executeRunInner(runId: string): Promise<void> {
  const run = await queryOne<RunRow>(
    `SELECT r.*, rb.steps, rb.approval_timeout_minutes, rb.name AS runbook_name
     FROM skynet.runbook_runs r
     JOIN skynet.runbooks rb ON rb.id = r.runbook_id
     WHERE r.id = $1`,
    [runId]
  );
  if (!run || run.status !== 'running') return;

  const steps: RunbookStep[] =
    typeof run.steps === 'string' ? JSON.parse(run.steps as unknown as string) : (run.steps || []);
  const simulated = run.mode === 'dry-run';
  let log = Array.isArray(run.log) ? run.log : [];
  let stepIdx = run.current_step;

  while (stepIdx < steps.length) {
    const step = steps[stepIdx];
    if (!step) break;

    switch (step.action) {
      case 'wait': {
        const minutes = step.params?.minutes ?? 5;
        const wakeAt = new Date(Date.now() + minutes * 60_000).toISOString();
        log = appendLog(log, {
          ts: new Date().toISOString(),
          step: stepIdx,
          action: 'wait',
          result: 'waiting',
          detail: simulated ? `(simulated) would wait ${minutes}m` : `waiting ${minutes}m before re-check`,
          simulated,
        });
        await updateRun(runId, { current_step: stepIdx + 1, next_wake_at: wakeAt, log });
        return; // tick() resumes after wake time
      }

      case 'run_diagnostic': {
        if (simulated) {
          log = appendLog(log, {
            ts: new Date().toISOString(), step: stepIdx, action: 'run_diagnostic',
            result: 'ok', detail: '(simulated) would queue run_diagnostic command', simulated: true,
          });
        } else {
          await query(
            `INSERT INTO skynet.command_queue (node_id, command, params, status)
             VALUES ($1, 'run_diagnostic', '{}', 'pending')`,
            [run.node_id]
          );
          log = appendLog(log, {
            ts: new Date().toISOString(), step: stepIdx, action: 'run_diagnostic',
            result: 'ok', detail: 'run_diagnostic command queued for node',
          });
        }
        stepIdx++;
        break;
      }

      case 'recheck': {
        const check = step.params?.check ?? 'block_advanced';
        const ok = await evaluateCheck(run, check);
        log = appendLog(log, {
          ts: new Date().toISOString(), step: stepIdx, action: 'recheck',
          result: ok ? 'ok' : 'info',
          detail: ok
            ? `re-check "${check}" passed — node recovered on its own`
            : `re-check "${check}" failed — escalating`,
          simulated,
        });
        if (ok) {
          await updateRun(runId, { status: 'completed', completed_at: new Date().toISOString(), log });
          return;
        }
        stepIdx++;
        break;
      }

      case 'restart': {
        if (simulated) {
          log = appendLog(log, {
            ts: new Date().toISOString(), step: stepIdx, action: 'restart',
            result: 'skipped',
            detail: '(simulated) would request operator approval to RESTART the node — no approval needed in dry-run',
            simulated: true,
          });
          stepIdx++;
        } else {
          log = appendLog(log, {
            ts: new Date().toISOString(), step: stepIdx, action: 'restart',
            result: 'waiting', detail: 'restart requires operator approval — request sent',
          });
          await updateRun(runId, {
            status: 'awaiting_approval',
            current_step: stepIdx,
            pending_action: 'restart',
            approval_requested_at: new Date().toISOString(),
            log,
          });
          await notifyApprovalRequest(run);
          return;
        }
        break;
      }

      default:
        stepIdx++;
    }
  }

  // Ran out of steps
  await updateRun(runId, { status: 'completed', completed_at: new Date().toISOString(), log });
}

async function evaluateCheck(run: RunRow, check: RecheckKind): Promise<boolean> {
  switch (check) {
    case 'block_advanced': {
      const latest = await queryOne<{ block_height: string | null }>(
        `SELECT block_height FROM skynet.node_metrics
         WHERE node_id = $1 ORDER BY collected_at DESC LIMIT 1`,
        [run.node_id]
      );
      if (!latest?.block_height || !run.trigger_block_height) return false;
      return Number(latest.block_height) > Number(run.trigger_block_height);
    }
    case 'peers_ok': {
      const latest = await queryOne<{ peer_count: number | null }>(
        `SELECT peer_count FROM skynet.node_metrics
         WHERE node_id = $1 ORDER BY collected_at DESC LIMIT 1`,
        [run.node_id]
      );
      return (latest?.peer_count ?? 0) >= PEER_DROP_THRESHOLD;
    }
    case 'node_online': {
      const node = await queryOne<{ last_heartbeat: string | null }>(
        `SELECT last_heartbeat FROM skynet.nodes WHERE id = $1`,
        [run.node_id]
      );
      if (!node?.last_heartbeat) return false;
      return Date.now() - new Date(node.last_heartbeat).getTime() < OFFLINE_MINUTES * 60_000;
    }
    default:
      return false;
  }
}

async function notifyApprovalRequest(run: RunRow): Promise<void> {
  try {
    const bot = getDefaultTelegramBot();
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3005';
    // #451 — show the actual runbook name (was node_name), HTML-escaped
    await bot.sendMessage(
      `🟡 <b>Runbook approval required</b>\n\n` +
        `<b>Runbook:</b> ${escapeHtml(run.runbook_name ?? run.trigger_type)}\n` +
        `<b>Node:</b> ${escapeHtml(run.node_name)} (${escapeHtml(run.trigger_type)})\n` +
        `<b>Action:</b> RESTART node\n\n` +
        `Approve or reject: ${baseUrl}/runbooks`
    );
  } catch {
    /* telegram not configured — approval still available on dashboard */
  }
}

// ─── Approvals ──────────────────────────────────────────────────────────────

export async function approveRun(runId: string, approvedBy: string): Promise<{ ok: boolean; error?: string }> {
  // #451 — claim the run atomically (UPDATE ... WHERE status='awaiting_approval')
  // inside a transaction with the command insert. The previous
  // check-then-act flow let two concurrent approvals both queue restarts,
  // and let an approve race the timeout-abort into restarting an aborted run.
  const exists = await queryOne<{ status: string }>(
    `SELECT status FROM skynet.runbook_runs WHERE id = $1`, [runId]
  );
  if (!exists) return { ok: false, error: 'Run not found' };
  if (exists.status !== 'awaiting_approval') {
    return { ok: false, error: `Run is ${exists.status}, not awaiting approval` };
  }

  const claimed = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE skynet.runbook_runs
       SET status = 'running',
           current_step = current_step + 1,
           pending_action = NULL,
           approval_requested_at = NULL,
           approved_by = $2
       WHERE id = $1 AND status = 'awaiting_approval'
       RETURNING *`,
      [runId, approvedBy]
    );
    if (rows.length === 0) return null; // lost the race to another approve/abort

    const run = rows[0] as RunRow;
    const log = appendLog(run.log, {
      ts: new Date().toISOString(), step: run.current_step - 1, action: 'restart',
      result: 'ok', detail: `restart approved by ${approvedBy} — command queued`,
    });
    await client.query(
      `UPDATE skynet.runbook_runs SET log = $2 WHERE id = $1`,
      [runId, JSON.stringify(log)]
    );
    await client.query(
      `INSERT INTO skynet.command_queue (node_id, command, params, status)
       VALUES ($1, 'restart', '{}', 'pending')`,
      [run.node_id]
    );
    return run;
  });

  if (!claimed) {
    return { ok: false, error: 'Run was already decided or aborted' };
  }

  await executeRun(runId);
  return { ok: true };
}

export async function rejectRun(runId: string, rejectedBy: string): Promise<{ ok: boolean; error?: string }> {
  const exists = await queryOne<{ status: string }>(
    `SELECT status FROM skynet.runbook_runs WHERE id = $1`, [runId]
  );
  if (!exists) return { ok: false, error: 'Run not found' };
  if (exists.status !== 'awaiting_approval') {
    return { ok: false, error: `Run is ${exists.status}, not awaiting approval` };
  }

  // #451 — atomic claim: only one reject/approve/abort can win
  const { rows } = await query<{ id: string; current_step: number; log: RunLogEntry[] }>(
    `UPDATE skynet.runbook_runs
     SET status = 'rejected', pending_action = NULL, approved_by = $2,
         completed_at = NOW()
     WHERE id = $1 AND status = 'awaiting_approval'
     RETURNING id, current_step, log`,
    [runId, rejectedBy]
  );
  if (rows.length === 0) {
    return { ok: false, error: 'Run was already decided or aborted' };
  }

  const run = rows[0]!;
  const log = appendLog(run.log, {
    ts: new Date().toISOString(), step: run.current_step, action: 'restart',
    result: 'skipped', detail: `restart rejected by ${rejectedBy} — run aborted`,
  });
  await updateRun(runId, { log });
  return { ok: true };
}

// ─── Scheduler tick (rides the alert engine loop) ──────────────────────────

export async function tickRunbooks(): Promise<void> {
  await ensureSeeded();
  // Resume runs whose wait window elapsed. #451 — claim atomically with a
  // single UPDATE...RETURNING: concurrent ticks (slow previous tick or a
  // second dashboard instance) serialize on row locks, and only the winner
  // sees the row (the loser's WHERE no longer matches next_wake_at=NULL),
  // so a run can never be executed twice concurrently.
  const dueRuns = await queryAll<{ id: string }>(
    `UPDATE skynet.runbook_runs
     SET next_wake_at = NULL
     WHERE status = 'running' AND next_wake_at IS NOT NULL AND next_wake_at <= NOW()
     RETURNING id`
  );
  for (const r of dueRuns) {
    try {
      await executeRun(r.id);
    } catch (err) {
      console.error('[Runbook] resume error:', (err as Error).message);
    }
  }

  // Abort approvals that timed out
  const timedOut = await queryAll<RunRow & { approval_timeout_minutes: number }>(
    `SELECT r.*, rb.approval_timeout_minutes
     FROM skynet.runbook_runs r
     JOIN skynet.runbooks rb ON rb.id = r.runbook_id
     WHERE r.status = 'awaiting_approval'
       AND r.approval_requested_at < NOW() - (rb.approval_timeout_minutes || ' minutes')::interval`
  );
  for (const run of timedOut) {
    // #451 — status-guarded abort: if an approve won the race since the
    // SELECT above, this UPDATE matches nothing and we must not touch the
    // run (the old unguarded update could abort a just-approved run whose
    // restart was already queued).
    const { rowCount } = await query(
      `UPDATE skynet.runbook_runs
       SET status = 'aborted', pending_action = NULL, completed_at = NOW()
       WHERE id = $1 AND status = 'awaiting_approval'`,
      [run.id]
    );
    if ((rowCount ?? 0) === 0) continue;

    const log = appendLog(run.log, {
      ts: new Date().toISOString(), step: run.current_step, action: 'restart',
      result: 'skipped',
      detail: `approval timed out after ${run.approval_timeout_minutes}m — run aborted safely (no action taken)`,
    });
    await updateRun(run.id, { log });
  }
}

// ─── Queries for API/UI ─────────────────────────────────────────────────────

export async function listRunbooks() {
  await ensureSeeded();
  return queryAll(
    `SELECT id, slug, name, description, trigger_type, mode, steps,
            approval_timeout_minutes, is_active, created_at
     FROM skynet.runbooks ORDER BY created_at ASC`
  );
}

export async function listRuns(limit = 50) {
  const safeLimit = Math.min(Math.max(Math.floor(limit) || 50, 1), 200);
  return queryAll(
    `SELECT r.id, r.runbook_id, rb.name AS runbook_name, rb.slug AS runbook_slug,
            r.node_id, r.node_name, r.trigger_type, r.mode, r.status, r.current_step,
            r.pending_action, r.approval_requested_at, r.approved_by,
            r.log, r.started_at, r.completed_at
     FROM skynet.runbook_runs r
     JOIN skynet.runbooks rb ON rb.id = r.runbook_id
     ORDER BY r.started_at DESC
     LIMIT $1`,
    [safeLimit]
  );
}

export async function setRunbookState(
  id: string,
  fields: { is_active?: boolean; mode?: 'dry-run' | 'live' }
): Promise<boolean> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (fields.is_active !== undefined) {
    sets.push(`is_active = $${params.length + 1}`);
    params.push(fields.is_active);
  }
  if (fields.mode !== undefined) {
    sets.push(`mode = $${params.length + 1}`);
    params.push(fields.mode);
  }
  if (sets.length === 0) return false;
  params.push(id);
  const result = await query(
    `UPDATE skynet.runbooks SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${params.length}`,
    params
  );
  return (result.rowCount ?? 0) > 0;
}

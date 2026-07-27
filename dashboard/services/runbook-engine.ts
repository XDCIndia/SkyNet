/**
 * Auto-Runbook Engine with Human-in-the-Loop (issue #431 —
 * docs/AUTO-RUNBOOK-ENGINE.md)
 *
 * Wires the alert engine to the command queue:
 *   alert fires → matching active runbook starts → safe steps run
 *   automatically (run_diagnostic, wait, recheck, add_peers) → destructive
 *   steps (restart, remove_peers) pause for operator approval with a timeout.
 *
 * Issue #751 — agent-executable playbooks:
 *   - Declarative playbook format (see docs/RUNBOOK-PLAYBOOKS.md): steps carry
 *     optional preconditions, rollback actions, and a destructive flag; the
 *     runbook carries a blast-radius classification and the remediation
 *     script it encodes (scripts/fix-*.sh).
 *   - validatePlaybook() is the schema validator used by the propose API and
 *     by any future playbook editor.
 *   - rollbackRun() reverses the destructive steps a run executed, in
 *     reverse order, with the same audit trail.
 *
 * Safety model:
 *   - Every runbook starts in 'dry-run' mode: the full flow executes but all
 *     actions are only LOGGED (simulated: true). Nothing touches the node.
 *   - Switching to 'live' is an explicit operator action.
 *   - One active run per (node, trigger) — enforced by a partial unique index.
 *   - Approval timeouts abort safely (and escalate); every decision lands in
 *     the audit log.
 */
import { query, queryOne, queryAll, withTransaction } from '@/lib/db';
import { getDefaultTelegramBot } from '@/lib/telegram';

// ─── Types ──────────────────────────────────────────────────────────────────

export type RunbookAction =
  | 'run_diagnostic'
  | 'wait'
  | 'recheck'
  | 'restart'
  | 'add_peers'
  | 'remove_peers';
export type RecheckKind = 'block_advanced' | 'peers_ok' | 'node_online';
export type BlastRadius = 'node' | 'service' | 'network';

export interface RollbackAction {
  action: Exclude<RunbookAction, 'wait' | 'recheck'>;
  params?: { peers?: string[] };
}

export interface RunbookStep {
  action: RunbookAction;
  params?: { minutes?: number; check?: RecheckKind; peers?: string[] };
  /** #751 — checks that must ALL pass before the step executes, else skipped. */
  preconditions?: RecheckKind[];
  /** #751 — overrides the default destructiveness of the action. */
  destructive?: boolean;
  /** #751 — action that undoes this step, used by rollbackRun(). */
  rollback?: RollbackAction;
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
  /** #751 — worst-case impact if the playbook misfires. */
  blast_radius: BlastRadius;
  /** #751 — the scripts/fix-*.sh remediation this playbook encodes. */
  source_script: string | null;
}

const RUNBOOK_ACTIONS: readonly RunbookAction[] = [
  'run_diagnostic',
  'wait',
  'recheck',
  'restart',
  'add_peers',
  'remove_peers',
];
const RECHECK_KINDS: readonly RecheckKind[] = ['block_advanced', 'peers_ok', 'node_online'];
const ROLLBACK_ACTIONS: readonly RollbackAction['action'][] = [
  'run_diagnostic',
  'restart',
  'add_peers',
  'remove_peers',
];

/** Actions that touch the node unless a step overrides `destructive`. */
const DEFAULT_DESTRUCTIVE: ReadonlySet<RunbookAction> = new Set(['restart', 'remove_peers']);

export function isDestructiveStep(step: RunbookStep): boolean {
  return step.destructive ?? DEFAULT_DESTRUCTIVE.has(step.action);
}

// ─── Playbook schema validation (#751) ─────────────────────────────────────

export interface PlaybookValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Validate the declarative playbook format (docs/RUNBOOK-PLAYBOOKS.md).
 * Accepts the steps array of a runbook. Structural problems are errors;
 * a destructive step without a rollback action is a warning (some actions,
 * e.g. restart, are genuinely irreversible).
 */
export function validatePlaybook(steps: unknown): PlaybookValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: false, errors: ['steps must be a non-empty array'], warnings };
  }

  steps.forEach((raw, i) => {
    const at = `steps[${i}]`;
    if (typeof raw !== 'object' || raw === null) {
      errors.push(`${at}: step must be an object`);
      return;
    }
    const step = raw as RunbookStep;

    if (!RUNBOOK_ACTIONS.includes(step.action)) {
      errors.push(`${at}.action: unknown action "${String(step.action)}"`);
      return; // params/preconditions are meaningless for an unknown action
    }

    if (step.action === 'wait') {
      const minutes = step.params?.minutes;
      if (minutes !== undefined && (typeof minutes !== 'number' || minutes < 1 || minutes > 120)) {
        errors.push(`${at}.params.minutes: must be a number between 1 and 120`);
      }
    }

    if (step.action === 'recheck') {
      const check = step.params?.check;
      if (check !== undefined && !RECHECK_KINDS.includes(check)) {
        errors.push(`${at}.params.check: unknown check "${String(check)}"`);
      }
    }

    if ((step.action === 'add_peers' || step.action === 'remove_peers') && step.params?.peers !== undefined) {
      const peers = step.params.peers;
      if (!Array.isArray(peers) || peers.some((p) => typeof p !== 'string')) {
        errors.push(`${at}.params.peers: must be an array of strings`);
      }
    }

    if (step.preconditions !== undefined) {
      if (!Array.isArray(step.preconditions) || step.preconditions.some((c) => !RECHECK_KINDS.includes(c))) {
        errors.push(`${at}.preconditions: must be an array of ${RECHECK_KINDS.join(' | ')}`);
      }
    }

    if (step.rollback !== undefined) {
      if (!ROLLBACK_ACTIONS.includes(step.rollback.action)) {
        errors.push(`${at}.rollback.action: must be one of ${ROLLBACK_ACTIONS.join(' | ')}`);
      }
    }

    if (isDestructiveStep(step) && !step.rollback) {
      warnings.push(`${at}: destructive action "${step.action}" has no rollback — it cannot be undone`);
    }
  });

  return { ok: errors.length === 0, errors, warnings };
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
// #751 — starter playbooks mapping to the scripts/fix-*.sh remediations.
// All ship in 'dry-run' mode; an operator must explicitly switch them live.

const TEMPLATES: Array<Omit<Runbook, 'id' | 'mode' | 'is_active'>> = [
  {
    slug: 'sync-stall-recovery',
    name: 'Sync Stall Recovery',
    description:
      'Block height frozen: run diagnostics, wait, re-check, and restart only with your approval. ' +
      'Encodes scripts/fix-sync-stall.sh.',
    trigger_type: 'sync_stall',
    blast_radius: 'node',
    source_script: 'scripts/fix-sync-stall.sh',
    steps: [
      { action: 'run_diagnostic', preconditions: ['node_online'] },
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
      'Peer count collapsed: re-add bootstrap peers, re-check, then restart only with your approval. ' +
      'Encodes scripts/fix-peer-drop.sh.',
    trigger_type: 'peer_drop',
    blast_radius: 'node',
    source_script: 'scripts/fix-peer-drop.sh',
    steps: [
      { action: 'wait', params: { minutes: 5 } },
      { action: 'recheck', params: { check: 'peers_ok' } },
      { action: 'add_peers' },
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
      'Node stopped heartbeating: restart only with your approval. ' +
      'Encodes scripts/fix-auto-detected-issues.sh.',
    trigger_type: 'node_offline',
    blast_radius: 'node',
    source_script: 'scripts/fix-auto-detected-issues.sh',
    steps: [{ action: 'restart' }],
    approval_timeout_minutes: 15,
  },
];

export async function seedRunbookTemplates(): Promise<void> {
  for (const t of TEMPLATES) {
    await query(
      `INSERT INTO skynet.runbooks
         (slug, name, description, trigger_type, mode, steps, approval_timeout_minutes,
          blast_radius, source_script)
       VALUES ($1, $2, $3, $4, 'dry-run', $5, $6, $7, $8)
       ON CONFLICT (slug) DO UPDATE SET
         -- #751 — template-shipped metadata stays in sync; operator-owned
         -- fields (mode, is_active, steps) are never clobbered by a reseed.
         blast_radius = EXCLUDED.blast_radius,
         source_script = EXCLUDED.source_script`,
      [
        t.slug,
        t.name,
        t.description,
        t.trigger_type,
        JSON.stringify(t.steps),
        t.approval_timeout_minutes,
        t.blast_radius,
        t.source_script,
      ]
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
  /** #751 — params snapshot for the action awaiting approval. */
  pending_params?: Record<string, unknown> | null;
  approval_requested_at: string | null;
  log: RunLogEntry[];
  next_wake_at: string | null;
  steps?: RunbookStep[];
  approval_timeout_minutes?: number;
  runbook_name?: string;
}

function parseSteps(steps: Runbook['steps'] | string | undefined): RunbookStep[] {
  if (!steps) return [];
  return typeof steps === 'string' ? JSON.parse(steps) : steps;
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
    pending_params: Record<string, unknown> | null;
    approval_requested_at: string | null;
    approved_by: string | null;
    next_wake_at: string | null;
    completed_at: string | null;
    log: RunLogEntry[];
  }>
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (k === 'log' || k === 'pending_params') {
      params.push(JSON.stringify(v));
    } else {
      params.push(v);
    }
    sets.push(`${k} = $${params.length}`);
  }
  params.push(runId);
  await query(`UPDATE skynet.runbook_runs SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
}

/**
 * Insert a run for a runbook against a node and kick off execution.
 * Shared by the alert-triggered path (handleAlertFired) and the
 * agent/operator-proposed path (startManualRun). Returns the new run id,
 * or null when a run is already active for this (node, trigger).
 */
async function startRun(
  rb: Runbook,
  origin: {
    nodeId: string;
    nodeName: string;
    alertId: number | null;
    triggerBlockHeight: string | null;
    detail: string;
  }
): Promise<string | null> {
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
      origin.nodeId,
      origin.nodeName,
      origin.alertId,
      rb.trigger_type,
      rb.mode,
      origin.triggerBlockHeight,
      JSON.stringify([
        {
          ts: new Date().toISOString(),
          step: -1,
          action: 'trigger',
          result: 'info',
          detail: `${origin.detail} (mode: ${rb.mode})`,
        } satisfies RunLogEntry,
      ]),
    ]
  );
  if (!inserted?.id) return null;
  await executeRun(inserted.id);
  return inserted.id;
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
        await startRun(rb, {
          nodeId: alert.nodeId,
          nodeName: alert.nodeName,
          alertId: alert.alertId,
          triggerBlockHeight: latestMetric?.block_height ?? null,
          detail: `Runbook "${rb.name}" started by alert: ${alert.title}`,
        });
      } catch (err) {
        console.error(`[Runbook] failed to start run for ${rb.slug}:`, (err as Error).message);
      }
    }
  } catch (err) {
    console.error('[Runbook] handleAlertFired error:', (err as Error).message);
  }
}

// ─── Playbook proposals (#751) ──────────────────────────────────────────────

/**
 * Candidate playbooks for an alert/investigation hypothesis. The
 * investigation agent (or an operator on the alert view) calls this, then
 * executes one via startManualRun; destructive steps still gate on human
 * approval.
 */
export async function proposePlaybooks(triggerType: string) {
  await ensureSeeded();
  const runbooks = await queryAll<Runbook>(
    `SELECT * FROM skynet.runbooks WHERE trigger_type = $1 AND is_active = true
     ORDER BY created_at ASC`,
    [triggerType]
  );
  return runbooks.map((rb) => {
    const steps = parseSteps(rb.steps);
    return {
      id: rb.id,
      slug: rb.slug,
      name: rb.name,
      description: rb.description,
      trigger_type: rb.trigger_type,
      mode: rb.mode,
      blast_radius: rb.blast_radius,
      source_script: rb.source_script,
      steps,
      validation: validatePlaybook(steps),
    };
  });
}

/**
 * Start a run for a proposed playbook against a node (agent- or
 * operator-initiated, as opposed to alert-triggered).
 */
export async function startManualRun(
  runbookId: string,
  nodeId: string,
  proposedBy: string
): Promise<{ ok: boolean; runId?: string; error?: string }> {
  const rb = await queryOne<Runbook>(
    `SELECT * FROM skynet.runbooks WHERE id = $1 AND is_active = true`,
    [runbookId]
  );
  if (!rb) return { ok: false, error: 'Runbook not found or inactive' };

  const node = await queryOne<{ id: string; name: string }>(
    `SELECT id, name FROM skynet.nodes WHERE id = $1`,
    [nodeId]
  );
  if (!node) return { ok: false, error: 'Node not found' };

  const latestMetric = await queryOne<{ block_height: string | null }>(
    `SELECT block_height FROM skynet.node_metrics
     WHERE node_id = $1 ORDER BY collected_at DESC LIMIT 1`,
    [nodeId]
  );

  const runId = await startRun(rb, {
    nodeId: node.id,
    nodeName: node.name,
    alertId: null,
    triggerBlockHeight: latestMetric?.block_height ?? null,
    detail: `Runbook "${rb.name}" proposed and started by ${proposedBy}`,
  });
  if (!runId) {
    return { ok: false, error: 'A run is already active for this node and trigger' };
  }
  return { ok: true, runId };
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

    // #751 — declarative preconditions: every check must pass or the step is
    // skipped (audit-logged) and the run continues with the next step.
    if (step.preconditions && step.preconditions.length > 0) {
      const failed: RecheckKind[] = [];
      for (const check of step.preconditions) {
        if (!(await evaluateCheck(run, check))) failed.push(check);
      }
      if (failed.length > 0) {
        log = appendLog(log, {
          ts: new Date().toISOString(),
          step: stepIdx,
          action: step.action,
          result: 'skipped',
          detail: `precondition(s) failed: ${failed.join(', ')} — step skipped`,
          simulated,
        });
        stepIdx++;
        continue;
      }
    }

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

      // Command actions — executed via skynet.command_queue. Safe commands
      // run immediately; destructive ones (#751 — restart, remove_peers, or
      // anything flagged `destructive: true`) pause for operator approval.
      case 'run_diagnostic':
      case 'add_peers':
      case 'remove_peers':
      case 'restart': {
        const action = step.action;
        const destructive = isDestructiveStep(step);
        const commandParams = step.params?.peers ? { peers: step.params.peers } : {};

        if (simulated) {
          log = appendLog(log, {
            ts: new Date().toISOString(), step: stepIdx, action,
            result: destructive ? 'skipped' : 'ok',
            detail: destructive
              ? `(simulated) would request operator approval to ${action.toUpperCase()} the node — no approval needed in dry-run`
              : `(simulated) would queue ${action} command`,
            simulated: true,
          });
          stepIdx++;
        } else if (destructive) {
          log = appendLog(log, {
            ts: new Date().toISOString(), step: stepIdx, action,
            result: 'waiting', detail: `${action} requires operator approval — request sent`,
          });
          await updateRun(runId, {
            status: 'awaiting_approval',
            current_step: stepIdx,
            pending_action: action,
            pending_params: commandParams,
            approval_requested_at: new Date().toISOString(),
            log,
          });
          await notifyApprovalRequest(run, action);
          return;
        } else {
          await query(
            `INSERT INTO skynet.command_queue (node_id, command, params, status)
             VALUES ($1, $2, $3, 'pending')`,
            [run.node_id, action, JSON.stringify(commandParams)]
          );
          log = appendLog(log, {
            ts: new Date().toISOString(), step: stepIdx, action,
            result: 'ok', detail: `${action} command queued for node`,
          });
          stepIdx++;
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

async function notifyApprovalRequest(run: RunRow, action: string): Promise<void> {
  try {
    const bot = getDefaultTelegramBot();
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3005';
    // #451 — show the actual runbook name (was node_name), HTML-escaped
    await bot.sendMessage(
      `🟡 <b>Runbook approval required</b>\n\n` +
        `<b>Runbook:</b> ${escapeHtml(run.runbook_name ?? run.trigger_type)}\n` +
        `<b>Node:</b> ${escapeHtml(run.node_name)} (${escapeHtml(run.trigger_type)})\n` +
        `<b>Action:</b> ${escapeHtml(action.toUpperCase())} node\n\n` +
        `Approve or reject: ${baseUrl}/runbooks`
    );
  } catch {
    /* telegram not configured — approval still available on dashboard */
  }
}

/** #751 — escalation when an approval gate times out and the run aborts. */
async function notifyApprovalExpired(run: RunRow): Promise<void> {
  try {
    const bot = getDefaultTelegramBot();
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3005';
    await bot.sendMessage(
      `🔴 <b>Runbook approval expired</b>\n\n` +
        `<b>Runbook:</b> ${escapeHtml(run.runbook_name ?? run.trigger_type)}\n` +
        `<b>Node:</b> ${escapeHtml(run.node_name)} (${escapeHtml(run.trigger_type)})\n` +
        `<b>Action:</b> ${escapeHtml((run.pending_action ?? 'restart').toUpperCase())} was NOT executed — ` +
        `run aborted safely after ${run.approval_timeout_minutes ?? '?'}m without a decision.\n\n` +
        `Review: ${baseUrl}/runbooks`
    );
  } catch {
    /* telegram not configured */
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
    // #751 — pending_action/pending_params are read from the claimed row and
    // cleared by a follow-up UPDATE, so any destructive action (not just
    // restart) can gate on approval and be queued with its params.
    const { rows } = await client.query(
      `UPDATE skynet.runbook_runs
       SET status = 'running',
           current_step = current_step + 1,
           approval_requested_at = NULL,
           approved_by = $2
       WHERE id = $1 AND status = 'awaiting_approval'
       RETURNING *`,
      [runId, approvedBy]
    );
    if (rows.length === 0) return null; // lost the race to another approve/abort

    const run = rows[0] as RunRow;
    const action = run.pending_action ?? 'restart';
    const commandParams = run.pending_params ?? {};
    const log = appendLog(run.log, {
      ts: new Date().toISOString(), step: run.current_step - 1, action,
      result: 'ok', detail: `${action} approved by ${approvedBy} — command queued`,
    });
    await client.query(
      `UPDATE skynet.runbook_runs
       SET log = $2, pending_action = NULL, pending_params = NULL
       WHERE id = $1`,
      [runId, JSON.stringify(log)]
    );
    await client.query(
      `INSERT INTO skynet.command_queue (node_id, command, params, status)
       VALUES ($1, $2, $3, 'pending')`,
      [run.node_id, action, JSON.stringify(commandParams)]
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

  // #451 — atomic claim: only one reject/approve/abort can win.
  // pending_action is captured from the claimed row (RETURNING yields
  // post-update values) and cleared by the follow-up updateRun below.
  const { rows } = await query<{ id: string; current_step: number; pending_action: string | null; log: RunLogEntry[] }>(
    `UPDATE skynet.runbook_runs
     SET status = 'rejected', approved_by = $2,
         completed_at = NOW()
     WHERE id = $1 AND status = 'awaiting_approval'
     RETURNING id, current_step, pending_action, log`,
    [runId, rejectedBy]
  );
  if (rows.length === 0) {
    return { ok: false, error: 'Run was already decided or aborted' };
  }

  const run = rows[0]!;
  const action = run.pending_action ?? 'restart';
  const log = appendLog(run.log, {
    ts: new Date().toISOString(), step: run.current_step, action,
    result: 'skipped', detail: `${action} rejected by ${rejectedBy} — run aborted`,
  });
  await updateRun(runId, { log, pending_action: null, pending_params: null });
  return { ok: true };
}

// ─── Rollback (#751) ────────────────────────────────────────────────────────

/**
 * Reverse the destructive actions a run executed, in reverse execution
 * order, using each step's declarative `rollback` action. Initiating a
 * rollback is itself the human decision (operator name is recorded), so
 * rollback commands do not gate again — but every one is audit-logged.
 *
 * Only terminal runs that actually executed actions ('completed', 'failed')
 * are eligible; dry-run runs and steps without a rollback action are
 * skipped with an explanatory error.
 */
export async function rollbackRun(runId: string, operator: string): Promise<{ ok: boolean; error?: string }> {
  const run = await queryOne<RunRow>(
    `SELECT r.*, rb.steps, rb.name AS runbook_name
     FROM skynet.runbook_runs r
     JOIN skynet.runbooks rb ON rb.id = r.runbook_id
     WHERE r.id = $1`,
    [runId]
  );
  if (!run) return { ok: false, error: 'Run not found' };
  if (run.status !== 'completed' && run.status !== 'failed') {
    return { ok: false, error: `Run is ${run.status}; only completed or failed runs can be rolled back` };
  }

  const steps = parseSteps(run.steps);
  const log0 = Array.isArray(run.log) ? run.log : [];

  // Destructive steps that actually executed (live, approved, result ok),
  // latest first.
  const executed = log0
    .filter((e) => e.step >= 0 && e.result === 'ok' && !e.simulated && steps[e.step] && isDestructiveStep(steps[e.step]!))
    .reverse();

  const plan = executed
    .map((e) => ({ stepIdx: e.step, rollback: steps[e.step]!.rollback! }))
    .filter((p) => p.rollback);

  if (executed.length === 0) {
    return { ok: false, error: 'Nothing to roll back — no destructive action was executed (dry-run or safe steps only)' };
  }
  if (plan.length === 0) {
    return { ok: false, error: 'Nothing reversible — the executed destructive step(s) declare no rollback action' };
  }

  // Atomic claim: a concurrent rollback of the same run loses the race.
  const { rowCount } = await query(
    `UPDATE skynet.runbook_runs
     SET status = 'rolled_back', rolled_back_by = $2, rolled_back_at = NOW()
     WHERE id = $1 AND status = $3`,
    [runId, operator, run.status]
  );
  if ((rowCount ?? 0) === 0) {
    return { ok: false, error: 'Run was already rolled back or changed state' };
  }

  let log = appendLog(log0, {
    ts: new Date().toISOString(),
    step: -1,
    action: 'rollback',
    result: 'info',
    detail: `rollback initiated by ${operator} — reversing ${plan.length} of ${executed.length} destructive action(s)`,
  });

  for (const p of plan) {
    const rbAction = p.rollback.action;
    const commandParams = p.rollback.params?.peers ? { peers: p.rollback.params.peers } : {};
    try {
      await query(
        `INSERT INTO skynet.command_queue (node_id, command, params, status)
         VALUES ($1, $2, $3, 'pending')`,
        [run.node_id, rbAction, JSON.stringify(commandParams)]
      );
      log = appendLog(log, {
        ts: new Date().toISOString(),
        step: p.stepIdx,
        action: 'rollback',
        result: 'ok',
        detail: `rollback for step ${p.stepIdx}: ${rbAction} command queued for node`,
      });
    } catch (err) {
      log = appendLog(log, {
        ts: new Date().toISOString(),
        step: p.stepIdx,
        action: 'rollback',
        result: 'failed',
        detail: `rollback for step ${p.stepIdx} failed: ${(err as Error).message.slice(0, 300)}`,
      });
    }
  }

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
      ts: new Date().toISOString(), step: run.current_step, action: run.pending_action ?? 'restart',
      result: 'skipped',
      detail: `approval timed out after ${run.approval_timeout_minutes}m — run aborted safely (no action taken)`,
    });
    await updateRun(run.id, { log });
    // #751 — escalation: an expired approval gate pages the operator so a
    // missed approval never silently drops a remediation.
    await notifyApprovalExpired(run);
  }
}

// ─── Queries for API/UI ─────────────────────────────────────────────────────

export async function listRunbooks() {
  await ensureSeeded();
  return queryAll(
    `SELECT id, slug, name, description, trigger_type, mode, steps,
            approval_timeout_minutes, is_active, blast_radius, source_script, created_at
     FROM skynet.runbooks ORDER BY created_at ASC`
  );
}

export async function listRuns(limit = 50) {
  const safeLimit = Math.min(Math.max(Math.floor(limit) || 50, 1), 200);
  return queryAll(
    `SELECT r.id, r.runbook_id, rb.name AS runbook_name, rb.slug AS runbook_slug,
            r.node_id, r.node_name, r.trigger_type, r.mode, r.status, r.current_step,
            r.pending_action, r.approval_requested_at, r.approved_by,
            r.rolled_back_by, r.rolled_back_at,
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

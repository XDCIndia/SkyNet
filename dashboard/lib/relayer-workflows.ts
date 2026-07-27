/**
 * Issue #707: Alert-triggered on-chain response actions — relayer workflows.
 *
 * A relayer workflow binds an alert trigger (rule types + minimum severity)
 * to one encoded security-response action from the #742 drill catalogue
 * (pause/unpause/blacklist/unblacklist/grant_role/revoke_role). When the
 * alert engine fires a matching alert, tryTriggerRelayerWorkflows() executes
 * every matching enabled workflow:
 *
 *   mode 'dry_run' (default) — the exact call is simulated via eth_call FROM
 *     actor_address against the chain's configured RPC (same simulation the
 *     #742 drills run against a fork, but here against the live chain's read
 *     path: eth_call persists no state). The outcome tells the operator what
 *     the live action would do right now.
 *   mode 'live' — the encoded call is dispatched to the workflow's relayer
 *     service (relayer_url) as an HMAC-SHA256-signed JSON request
 *     (RELAYER_SIGNING_SECRET, GitHub-style "sha256=<hex>" header, same
 *     scheme as lib/webhook-queue.ts). The relayer signs and submits the
 *     transaction; the dashboard NEVER holds private keys.
 *
 * Safety posture:
 *   - Workflows are created disabled and in dry_run mode — both flips are
 *     deliberate operator actions.
 *   - cooldown_minutes rate-limits automatic triggers per workflow; a
 *     workflow inside its cooldown window is skipped (logged, not recorded —
 *     cooldown skips are noise, not audit events).
 *   - Live dispatch fails closed when RELAYER_SIGNING_SECRET is unset.
 *   - Every execution (alert or manual) is recorded in
 *     skynet.relayer_workflow_executions with the exact calldata snapshot.
 *
 * Degradation contract (same as #742): no RPC, relayer or DB failure may
 * throw out of this module — failures are recorded on the execution row.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import {
  DRILL_ACTIONS,
  decodeRevertReason,
  encodeDrillCalldata,
  jsonRpcCall,
  type DrillAction,
} from './security-drills';
import { rpcUrlForChain } from './contract-watches';
import { signWebhookPayload, WEBHOOK_SIGNATURE_HEADER } from './webhook-queue';

/** Workflows reuse the #742 action catalogue verbatim. */
export type RelayerAction = DrillAction;
export const RELAYER_ACTIONS: readonly RelayerAction[] = DRILL_ACTIONS;

export type WorkflowMode = 'dry_run' | 'live';
export type ExecutionStatus = 'pending' | 'simulated' | 'reverted' | 'dispatched' | 'failed';
export type TriggerSource = 'alert' | 'manual';

// ─────────────────────────────────────────────────────────────
// Row mapping (SELECT-list order must match)
// ─────────────────────────────────────────────────────────────

export interface RelayerWorkflow {
  id: number;
  name: string;
  enabled: boolean;
  /** Empty = trigger on every alert rule type. */
  triggerRuleTypes: string[];
  minSeverity: 'info' | 'warning' | 'critical';
  action: RelayerAction;
  chainId: number;
  targetAddress: string;
  actorAddress: string;
  paramAddress: string | null;
  paramRole: string | null;
  mode: WorkflowMode;
  relayerUrl: string | null;
  cooldownMinutes: number;
  notes: string | null;
  lastTriggeredAt: string | null;
  triggerCount: number;
  createdAt: string;
  updatedAt: string;
}

export const RELAYER_WORKFLOW_COLUMNS = `
  id, name, enabled, trigger_rule_types, min_severity, action, chain_id,
  target_address, actor_address, param_address, param_role, mode, relayer_url,
  cooldown_minutes, notes, last_triggered_at, trigger_count,
  created_at, updated_at
`;

export function rowToWorkflow(r: any): RelayerWorkflow {
  return {
    id: Number(r.id),
    name: String(r.name),
    enabled: Boolean(r.enabled),
    triggerRuleTypes: Array.isArray(r.trigger_rule_types)
      ? r.trigger_rule_types.map(String)
      : [],
    minSeverity: (r.min_severity || 'critical') as RelayerWorkflow['minSeverity'],
    action: r.action as RelayerAction,
    chainId: Number(r.chain_id),
    targetAddress: String(r.target_address).toLowerCase(),
    actorAddress: String(r.actor_address).toLowerCase(),
    paramAddress: r.param_address != null ? String(r.param_address).toLowerCase() : null,
    paramRole: r.param_role ?? null,
    mode: (r.mode || 'dry_run') as WorkflowMode,
    relayerUrl: r.relayer_url ?? null,
    cooldownMinutes: Number(r.cooldown_minutes ?? 60),
    notes: r.notes ?? null,
    lastTriggeredAt: r.last_triggered_at ?? null,
    triggerCount: Number(r.trigger_count ?? 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// ─────────────────────────────────────────────────────────────
// Trigger matching (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

const SEVERITY_RANK: Record<string, number> = { info: 1, warning: 2, critical: 3 };

/** Numeric rank for severity comparison; unknown severities rank lowest. */
export function severityRank(severity: string): number {
  return SEVERITY_RANK[severity] ?? 0;
}

/**
 * Does this workflow trigger on the given alert? Pure — the enabled flag,
 * cooldown and execution concerns live with the caller.
 */
export function workflowMatchesAlert(
  workflow: Pick<RelayerWorkflow, 'triggerRuleTypes' | 'minSeverity'>,
  alert: { ruleType: string; severity: string }
): boolean {
  if (severityRank(alert.severity) < severityRank(workflow.minSeverity)) return false;
  if (workflow.triggerRuleTypes.length === 0) return true;
  return workflow.triggerRuleTypes.includes(alert.ruleType);
}

/** True when the workflow fired within its cooldown window. */
export function isInWorkflowCooldown(
  workflow: Pick<RelayerWorkflow, 'lastTriggeredAt' | 'cooldownMinutes'>,
  now: Date = new Date()
): boolean {
  if (!workflow.lastTriggeredAt) return false;
  const elapsedMs = now.getTime() - new Date(workflow.lastTriggeredAt).getTime();
  return elapsedMs < workflow.cooldownMinutes * 60_000;
}

// ─────────────────────────────────────────────────────────────
// Execution
// ─────────────────────────────────────────────────────────────

type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

export interface RelayerWorkflowDeps {
  queryFn?: QueryFn;
  fetchImpl?: typeof fetch;
  rpcUrlForChain?: (chainId: number) => string | null;
  /** Defaults to process.env.RELAYER_SIGNING_SECRET. */
  signingSecret?: string | null;
}

export interface WorkflowExecutionResult {
  ok: boolean;
  executionId?: number;
  status?: ExecutionStatus;
  error?: string;
  revertReason?: string | null;
  txHash?: string | null;
}

const RELAYER_TIMEOUT_MS = 15_000;
const USER_AGENT = 'XDC-SkyNet-RelayerWorkflow/1.0';

function sanitizeError(err: unknown, maxLen = 300): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, maxLen);
}

/**
 * Execute a workflow's encoded action once and record the outcome. Never
 * throws. Dry-run simulates via eth_call; live dispatches to the relayer
 * service. Updates the workflow's last_triggered_at / trigger_count so the
 * alert-path cooldown engages.
 */
export async function executeRelayerWorkflow(
  workflowId: number,
  opts: { triggerSource: TriggerSource; alertId?: number | null },
  deps: RelayerWorkflowDeps = {}
): Promise<WorkflowExecutionResult> {
  const queryFn: QueryFn = deps.queryFn ?? query;

  let workflow: RelayerWorkflow | null = null;
  try {
    const res = await queryFn(
      `SELECT ${RELAYER_WORKFLOW_COLUMNS} FROM skynet.relayer_workflows WHERE id = $1`,
      [workflowId]
    );
    workflow = res.rows[0] ? rowToWorkflow(res.rows[0]) : null;
  } catch (err: any) {
    if (err?.message?.includes('does not exist')) {
      return { ok: false, error: 'Migration 179 not applied — relayer_workflows missing' };
    }
    logger.error('[RelayerWorkflow] failed to load workflow',
      err instanceof Error ? err : new Error(String(err)), { workflowId });
    return { ok: false, error: 'Failed to load workflow' };
  }
  if (!workflow) return { ok: false, error: 'Workflow not found' };

  return executeLoadedWorkflow(workflow, opts, { ...deps, queryFn });
}

/** Shared execution core for the alert path (preloaded row) and the API. */
async function executeLoadedWorkflow(
  workflow: RelayerWorkflow,
  opts: { triggerSource: TriggerSource; alertId?: number | null },
  deps: RelayerWorkflowDeps & { queryFn: QueryFn }
): Promise<WorkflowExecutionResult> {
  const { queryFn } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const urlForChain = deps.rpcUrlForChain ?? rpcUrlForChain;

  // Re-validate + encode before inserting the audit row: a hand-edited row
  // must fail as an execution error, not as an unhandled throw.
  let calldata: string;
  try {
    calldata = encodeDrillCalldata(workflow.action, {
      address: workflow.paramAddress,
      role: workflow.paramRole,
    });
  } catch (err: any) {
    calldata = '';
    const error = `invalid workflow definition: ${sanitizeError(err)}`;
    const executionId = await insertExecution(queryFn, workflow, opts, '0x', {
      status: 'failed',
      error,
    });
    await touchWorkflow(queryFn, workflow.id);
    logger.warn('[RelayerWorkflow] invalid definition', { workflowId: workflow.id, error });
    return { ok: false, executionId: executionId ?? undefined, status: 'failed', error };
  }

  const executionId = await insertExecution(queryFn, workflow, opts, calldata, {
    status: 'pending',
  });

  // Persist whatever outcome the execution reaches — one code path.
  const finish = async (
    status: ExecutionStatus,
    fields: { error?: string | null; revertReason?: string | null; txHash?: string | null; relayerResponse?: string | null } = {}
  ): Promise<WorkflowExecutionResult> => {
    try {
      await queryFn(
        `UPDATE skynet.relayer_workflow_executions
            SET status = $2, error = $3, revert_reason = $4, tx_hash = $5,
                relayer_response = $6, completed_at = NOW()
          WHERE id = $1`,
        [
          executionId,
          status,
          fields.error ?? null,
          fields.revertReason ?? null,
          fields.txHash ?? null,
          fields.relayerResponse ?? null,
        ]
      );
    } catch (err: any) {
      logger.error('[RelayerWorkflow] failed to persist outcome',
        err instanceof Error ? err : new Error(String(err)), { executionId });
    }
    await touchWorkflow(queryFn, workflow.id);
    return {
      ok: status === 'simulated' || status === 'dispatched',
      executionId: executionId ?? undefined,
      status,
      error: fields.error ?? undefined,
      revertReason: fields.revertReason ?? undefined,
      txHash: fields.txHash ?? undefined,
    };
  };

  if (executionId == null) {
    // The audit row itself could not be written — still attempt nothing and
    // report: an unaudited on-chain action must never leave the dashboard.
    return { ok: false, status: 'failed', error: 'failed to record execution audit row' };
  }

  if (workflow.mode === 'live') {
    return finishLive(workflow, executionId, opts, calldata, deps, finish);
  }
  return finishDryRun(workflow, calldata, { fetchImpl, urlForChain }, finish);
}

async function insertExecution(
  queryFn: QueryFn,
  workflow: RelayerWorkflow,
  opts: { triggerSource: TriggerSource; alertId?: number | null },
  calldata: string,
  fields: { status: ExecutionStatus; error?: string | null }
): Promise<number | null> {
  try {
    const res = await queryFn(
      `INSERT INTO skynet.relayer_workflow_executions
         (workflow_id, alert_id, trigger_source, action, chain_id,
          target_address, calldata, mode, status, error,
          completed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
               CASE WHEN $9 = 'pending' THEN NULL ELSE NOW() END)
       RETURNING id`,
      [
        workflow.id,
        opts.alertId ?? null,
        opts.triggerSource,
        workflow.action,
        workflow.chainId,
        workflow.targetAddress,
        calldata,
        workflow.mode,
        fields.status,
        fields.error ?? null,
      ]
    );
    return res.rows[0] ? Number(res.rows[0].id) : null;
  } catch (err: any) {
    logger.error('[RelayerWorkflow] failed to insert execution',
      err instanceof Error ? err : new Error(String(err)), { workflowId: workflow.id });
    return null;
  }
}

async function touchWorkflow(queryFn: QueryFn, workflowId: number): Promise<void> {
  try {
    await queryFn(
      `UPDATE skynet.relayer_workflows
          SET last_triggered_at = NOW(), trigger_count = trigger_count + 1,
              updated_at = NOW()
        WHERE id = $1`,
      [workflowId]
    );
  } catch (err: any) {
    logger.error('[RelayerWorkflow] failed to update trigger bookkeeping',
      err instanceof Error ? err : new Error(String(err)), { workflowId });
  }
}

type FinishFn = (
  status: ExecutionStatus,
  fields?: { error?: string | null; revertReason?: string | null; txHash?: string | null; relayerResponse?: string | null }
) => Promise<WorkflowExecutionResult>;

/** Dry-run: simulate the exact call FROM the relayer actor via eth_call. */
async function finishDryRun(
  workflow: RelayerWorkflow,
  calldata: string,
  deps: { fetchImpl: typeof fetch; urlForChain: (chainId: number) => string | null },
  finish: FinishFn
): Promise<WorkflowExecutionResult> {
  const rpcUrl = deps.urlForChain(workflow.chainId);
  if (!rpcUrl) {
    return finish('failed', { error: `no RPC configured for chain ${workflow.chainId}` });
  }

  const call = await jsonRpcCall(
    rpcUrl,
    'eth_call',
    [{ from: workflow.actorAddress, to: workflow.targetAddress, data: calldata }, 'latest'],
    deps.fetchImpl
  );
  if (!call.ok) {
    if (call.rpcError) {
      const reason = decodeRevertReason(call.rpcError.data) ?? call.rpcError.message;
      logger.warn('[RelayerWorkflow] dry-run reverted', { workflowId: workflow.id, reason: reason.slice(0, 200) });
      return finish('reverted', { revertReason: reason.slice(0, 500) });
    }
    return finish('failed', { error: `eth_call failed: ${call.error}` });
  }

  logger.info('[RelayerWorkflow] dry-run simulated', { workflowId: workflow.id });
  return finish('simulated');
}

/**
 * Live: dispatch the encoded call to the workflow's relayer service as an
 * HMAC-signed JSON request. Fails closed without RELAYER_SIGNING_SECRET.
 */
async function finishLive(
  workflow: RelayerWorkflow,
  executionId: number,
  opts: { triggerSource: TriggerSource; alertId?: number | null },
  calldata: string,
  deps: RelayerWorkflowDeps,
  finish: FinishFn
): Promise<WorkflowExecutionResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const secret = deps.signingSecret !== undefined ? deps.signingSecret : (process.env.RELAYER_SIGNING_SECRET ?? null);

  if (!workflow.relayerUrl) {
    return finish('failed', { error: 'live mode requires relayer_url' });
  }
  if (!secret) {
    return finish('failed', { error: 'RELAYER_SIGNING_SECRET is not set — refusing unsigned live dispatch' });
  }

  const body = JSON.stringify({
    type: 'skynet.relayer_workflow',
    execution_id: executionId,
    workflow_id: workflow.id,
    alert_id: opts.alertId ?? null,
    trigger_source: opts.triggerSource,
    chain_id: workflow.chainId,
    action: workflow.action,
    target: workflow.targetAddress,
    from: workflow.actorAddress,
    data: calldata,
  });

  try {
    const res = await fetchImpl(workflow.relayerUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(body, secret),
      },
      body,
      signal: AbortSignal.timeout(RELAYER_TIMEOUT_MS),
    });

    const text = await res.text().catch(() => '');
    const relayerResponse = text.slice(0, 500) || null;
    if (!res.ok) {
      return finish('failed', {
        error: `relayer responded HTTP ${res.status}`,
        relayerResponse,
      });
    }

    // The relayer may return the submitted tx hash ({ "tx_hash": "0x…" }).
    let txHash: string | null = null;
    try {
      const parsed = JSON.parse(text);
      const candidate = parsed?.tx_hash ?? parsed?.txHash;
      if (typeof candidate === 'string' && /^0x[0-9a-fA-F]{64}$/.test(candidate)) {
        txHash = candidate.toLowerCase();
      }
    } catch {
      // Non-JSON 2xx is fine — the dispatch itself succeeded.
    }

    logger.info('[RelayerWorkflow] dispatched to relayer', { workflowId: workflow.id, executionId, txHash });
    return finish('dispatched', { txHash, relayerResponse });
  } catch (err: any) {
    const message =
      err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : sanitizeError(err);
    return finish('failed', { error: `relayer dispatch failed: ${message}` });
  }
}

// ─────────────────────────────────────────────────────────────
// Alert engine entry point (fire-and-forget — never throws)
// ─────────────────────────────────────────────────────────────

export interface AlertFiredInput {
  alertId: number;
  ruleType: string;
  severity: string;
  nodeId?: string | null;
  nodeName?: string | null;
  title?: string;
}

/**
 * Evaluate every enabled workflow against a freshly-fired alert and execute
 * the matches. Called fire-and-forget from the alert engine delivery stage;
 * all failures (missing migration, DB down, RPC down) are swallowed after
 * logging so alerting is never delayed or broken by response actions.
 */
export async function tryTriggerRelayerWorkflows(
  alert: AlertFiredInput,
  deps: RelayerWorkflowDeps = {}
): Promise<void> {
  const queryFn: QueryFn = deps.queryFn ?? query;

  let workflows: RelayerWorkflow[];
  try {
    const res = await queryFn(
      `SELECT ${RELAYER_WORKFLOW_COLUMNS} FROM skynet.relayer_workflows WHERE enabled = TRUE`
    );
    workflows = res.rows.map(rowToWorkflow);
  } catch (err: any) {
    // Migration 179 not applied yet is a normal degraded state, not an error.
    if (err?.message?.includes('does not exist')) return;
    logger.error('[RelayerWorkflow] failed to load workflows',
      err instanceof Error ? err : new Error(String(err)), { alertId: alert.alertId });
    return;
  }

  for (const workflow of workflows) {
    try {
      if (!workflowMatchesAlert(workflow, alert)) continue;
      if (isInWorkflowCooldown(workflow)) {
        logger.debug('[RelayerWorkflow] skipping — in cooldown', {
          workflowId: workflow.id,
          alertId: alert.alertId,
        });
        continue;
      }
      const result = await executeLoadedWorkflow(
        workflow,
        { triggerSource: 'alert', alertId: alert.alertId },
        { ...deps, queryFn }
      );
      if (!result.ok) {
        logger.warn('[RelayerWorkflow] alert-triggered execution did not succeed', {
          workflowId: workflow.id,
          alertId: alert.alertId,
          status: result.status,
          error: result.error,
        });
      }
    } catch (err: any) {
      // Belt-and-braces: one workflow's failure must not block the others.
      logger.error('[RelayerWorkflow] unexpected trigger failure',
        err instanceof Error ? err : new Error(String(err)),
        { workflowId: workflow.id, alertId: alert.alertId });
    }
  }
}

/**
 * Issue #415 — client-side wiring for the #731 rollout gate engine.
 *
 * lib/rollout-gate.ts (pure gate math) and its route
 * (/api/v1/upgrades/plans/[id]/gate, 45 tests total across both) shipped
 * with no consumer: nothing in the dashboard ever called it. These are the
 * only fetch wrappers the /upgrades UI needs to surface gate history, run an
 * evaluation, and drive the plan's existing continue/cancel actions.
 *
 * Kept as plain functions (no React) so they are testable with a mocked
 * `fetch`, the same separation lib/hooks/useVisibilityPolling.ts uses for
 * `startVisibilityPolling`.
 */

import type { GateStatus, GateThresholds, GateVerdict } from './rollout-gate';

/** Status stored on a skynet.rollout_health_gates row — 'pending' exists only
 * before an evaluation completes; evaluateGate() itself never returns it. */
export type GateRowStatus = 'pending' | GateStatus;

export interface GateHistoryEntry {
  id: number;
  plan_id: number;
  cohort: 'canary' | 'fleet';
  status: GateRowStatus;
  node_ids: string[];
  thresholds: GateThresholds | null;
  results: GateVerdict | null;
  healthy_percent: number | null;
  evaluated_at: string | null;
  evaluated_by: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface EvaluateGateOptions {
  cohort?: 'canary' | 'fleet';
  canaryPercent?: number;
  canarySize?: number;
  notes?: string;
  evaluatedBy?: string;
}

export interface ContinuePlanResponse {
  ok: boolean;
  message: string;
  planId: number;
  completed: boolean;
  nextBatchSize?: number;
  nextBatch?: string[];
  remaining?: number;
}

export interface CancelPlanResponse {
  ok: boolean;
  planId: number;
}

async function unwrap<T>(res: Response, fallback: string): Promise<T> {
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    // `detail` (when present) is the specific underlying message from
    // lib/upgrade-planner.ts (e.g. "Plan is paused, cannot continue");
    // `error` on those routes is just the generic "Failed to ..." wrapper.
    throw new Error(body?.detail || body?.error || `${fallback} (HTTP ${res.status})`);
  }
  return body as T;
}

/** GET gate evaluation history for a plan, newest first (route caps at 50). */
export async function fetchGateHistory(
  planId: number,
  headers: HeadersInit
): Promise<GateHistoryEntry[]> {
  const res = await fetch(`/api/v1/upgrades/plans/${planId}/gate`, {
    headers,
    cache: 'no-store',
  });
  const body = await unwrap<{ success: boolean; data: GateHistoryEntry[] }>(
    res,
    'Failed to load gate history'
  );
  return body.data || [];
}

/** POST — evaluate the rollout gate now and persist the verdict. Admin-only. */
export async function evaluateGate(
  planId: number,
  options: EvaluateGateOptions,
  headers: HeadersInit
): Promise<GateHistoryEntry> {
  const res = await fetch(`/api/v1/upgrades/plans/${planId}/gate`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  });
  const body = await unwrap<{ success: boolean; data: GateHistoryEntry }>(
    res,
    'Gate evaluation failed'
  );
  return body.data;
}

/**
 * POST /api/upgrades/[id]/continue — unlock the next batch (#780). Enqueues
 * `command = 'upgrade'` into skynet.command_queue via lib/upgrade-planner.ts;
 * that command is not implemented by agents/skyone/agent.sh (see
 * UPGRADE_COMMAND there), so this advances the plan's own bookkeeping without
 * the node necessarily applying anything yet — see #845.
 */
export async function continueUpgradePlan(
  planId: number,
  headers: HeadersInit
): Promise<ContinuePlanResponse> {
  const res = await fetch(`/api/upgrades/${planId}/continue`, {
    method: 'POST',
    headers,
  });
  return unwrap<ContinuePlanResponse>(res, 'Continue failed');
}

/**
 * POST /api/upgrades/[id]/cancel — halt the rollout: pending/in-progress
 * nodes are marked skipped and queued commands are marked failed. This does
 * NOT revert any node to a previous client version (there is no such
 * primitive yet — ADR-008 item 3 / #845); it only stops forward progress.
 */
export async function cancelUpgradePlan(
  planId: number,
  headers: HeadersInit
): Promise<CancelPlanResponse> {
  const res = await fetch(`/api/upgrades/${planId}/cancel`, {
    method: 'POST',
    headers,
  });
  return unwrap<CancelPlanResponse>(res, 'Cancel failed');
}

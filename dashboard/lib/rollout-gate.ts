/**
 * Issue #731 — Post-upgrade rollout health gate (canary cohort verification).
 *
 * Pure functions only — no DB access — so cohort selection, per-node health
 * verdicts and gate aggregation are unit-testable with fixtures. The API
 * route (/api/v1/upgrades/plans/[id]/gate) wires these to skynet.upgrade_plans
 * and skynet.node_metrics and persists each evaluation in
 * skynet.rollout_health_gates (migration 180).
 *
 * Rollout flow: an upgrade plan with strategy 'canary' upgrades a small
 * canary cohort first. The gate re-checks the cohort's post-upgrade health
 * (version reached, sync state, block lag vs the cohort tip, peers, RPC
 * latency) and returns passed/failed — the fleet-wide rollout must only
 * proceed on a passed canary gate.
 */

import { isVersionAtLeast } from './upgrades';

export interface GateThresholds {
  /** Max blocks a node may trail the cohort tip before it counts unhealthy. */
  maxBlockLag: number;
  /** Minimum connected peers. */
  minPeerCount: number;
  /** Maximum acceptable RPC latency in ms. */
  maxRpcLatencyMs: number;
  /** Percent of the cohort that must be healthy for the gate to pass. */
  minHealthyPercent: number;
  /** Metrics older than this many minutes count as "no recent metrics". */
  windowMinutes: number;
  /** When true, nodes must report client_version >= the plan target version. */
  requireTargetVersion: boolean;
}

export const DEFAULT_GATE_THRESHOLDS: GateThresholds = {
  maxBlockLag: 25,
  minPeerCount: 3,
  maxRpcLatencyMs: 2000,
  minHealthyPercent: 100,
  windowMinutes: 10,
  requireTargetVersion: true,
};

/** A node's latest metric sample, shaped like a skynet.node_metrics row. */
export interface NodeHealthSample {
  nodeId: string;
  blockHeight: number | null;
  peerCount: number | null;
  rpcLatencyMs: number | null;
  isSyncing: boolean | null;
  clientVersion: string | null;
  /** Epoch ms of the sample's collected_at; null when no metrics exist. */
  collectedAtMs: number | null;
}

export interface NodeHealthVerdict {
  nodeId: string;
  healthy: boolean;
  /** Human-readable failure reasons; empty when healthy. */
  reasons: string[];
}

export type GateStatus = 'passed' | 'failed' | 'halted';

export interface GateVerdict {
  status: GateStatus;
  total: number;
  healthy: number;
  healthyPercent: number;
  /** Highest block height seen across the cohort (the lag reference). */
  referenceTip: number | null;
  perNode: NodeHealthVerdict[];
}

/**
 * Deterministic 32-bit FNV-1a hash — stable across runs and processes, so
 * the canary cohort for a given plan is always the same nodes (no Math.random
 * in a rollout path).
 */
export function stableHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export interface CanaryOptions {
  /** Exact cohort size. Wins over percent when both are given. */
  size?: number;
  /** Percent of the fleet to canary (default 10, minimum 1 node). */
  percent?: number;
}

/**
 * Pick the canary cohort from a plan's node list. Deterministic: nodes are
 * ordered by stableHash(nodeId) and the first N are taken. Returns [] for
 * an empty fleet.
 */
export function selectCanaryCohort(nodeIds: string[], options: CanaryOptions = {}): string[] {
  if (!Array.isArray(nodeIds) || nodeIds.length === 0) return [];

  let n: number;
  if (options.size !== undefined) {
    n = Math.floor(options.size);
  } else {
    const percent = options.percent ?? 10;
    n = Math.ceil((nodeIds.length * percent) / 100);
  }
  n = Math.max(1, Math.min(n, nodeIds.length));

  return [...nodeIds].sort((a, b) => stableHash(a) - stableHash(b)).slice(0, n);
}

/**
 * Merge caller-supplied threshold overrides over the defaults, clamping
 * garbage to the default for each field (hostile input must not weaken the
 * gate: a NaN/negative override falls back, never disables the check).
 */
export function mergeThresholds(overrides?: Partial<GateThresholds> | null): GateThresholds {
  const out = { ...DEFAULT_GATE_THRESHOLDS };
  if (!overrides || typeof overrides !== 'object') return out;

  const numericKeys = [
    'maxBlockLag',
    'minPeerCount',
    'maxRpcLatencyMs',
    'windowMinutes',
  ] as const;
  for (const key of numericKeys) {
    const v = overrides[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[key] = Math.floor(v);
  }

  const pct = overrides.minHealthyPercent;
  if (typeof pct === 'number' && Number.isFinite(pct) && pct > 0 && pct <= 100) {
    out.minHealthyPercent = pct;
  }

  if (typeof overrides.requireTargetVersion === 'boolean') {
    out.requireTargetVersion = overrides.requireTargetVersion;
  }

  return out;
}

/**
 * Evaluate one node's post-upgrade health against the thresholds.
 * `referenceTip` is the cohort's highest block height (lag baseline);
 * `targetVersion` is the plan's target version (null disables the check).
 * Fails closed: missing/stale metrics make a node unhealthy.
 */
export function evaluateNodeHealth(
  sample: NodeHealthSample,
  thresholds: GateThresholds,
  referenceTip: number | null,
  targetVersion: string | null,
  nowMs: number = Date.now(),
): NodeHealthVerdict {
  const reasons: string[] = [];

  if (sample.collectedAtMs === null || !Number.isFinite(sample.collectedAtMs)) {
    reasons.push('no metrics reported');
  } else if (nowMs - sample.collectedAtMs > thresholds.windowMinutes * 60_000) {
    reasons.push(`metrics stale (older than ${thresholds.windowMinutes}m window)`);
  }

  if (sample.isSyncing === true) {
    reasons.push('node still syncing');
  }

  if (sample.blockHeight === null || !Number.isFinite(sample.blockHeight)) {
    reasons.push('block height unknown');
  } else if (referenceTip !== null && referenceTip - sample.blockHeight > thresholds.maxBlockLag) {
    reasons.push(`block lag ${referenceTip - sample.blockHeight} exceeds max ${thresholds.maxBlockLag}`);
  }

  if (sample.peerCount === null || !Number.isFinite(sample.peerCount)) {
    reasons.push('peer count unknown');
  } else if (sample.peerCount < thresholds.minPeerCount) {
    reasons.push(`peer count ${sample.peerCount} below min ${thresholds.minPeerCount}`);
  }

  if (
    sample.rpcLatencyMs !== null &&
    Number.isFinite(sample.rpcLatencyMs) &&
    sample.rpcLatencyMs > thresholds.maxRpcLatencyMs
  ) {
    reasons.push(`rpc latency ${sample.rpcLatencyMs}ms exceeds max ${thresholds.maxRpcLatencyMs}ms`);
  }

  if (thresholds.requireTargetVersion && targetVersion) {
    if (!isVersionAtLeast(sample.clientVersion, targetVersion)) {
      reasons.push(`target version ${targetVersion} not reached`);
    }
  }

  return { nodeId: sample.nodeId, healthy: reasons.length === 0, reasons };
}

/**
 * Aggregate per-node verdicts into the gate decision. The lag baseline is
 * the cohort's own tip, so a gate can be evaluated without fleet-wide data.
 *
 * Status semantics:
 *   passed — healthyPercent >= minHealthyPercent (and cohort non-empty)
 *   failed — at least one node evaluated and the healthy share is too low
 *   halted — nothing to evaluate (empty cohort or zero metric samples);
 *            the rollout must not proceed on an unverifiable gate
 */
export function evaluateGate(
  samples: NodeHealthSample[],
  thresholds: GateThresholds = DEFAULT_GATE_THRESHOLDS,
  targetVersion: string | null = null,
  nowMs: number = Date.now(),
): GateVerdict {
  const tips = samples
    .map((s) => s.blockHeight)
    .filter((h): h is number => h !== null && Number.isFinite(h));
  const referenceTip = tips.length > 0 ? Math.max(...tips) : null;

  const perNode = samples.map((s) =>
    evaluateNodeHealth(s, thresholds, referenceTip, targetVersion, nowMs),
  );

  const total = perNode.length;
  const healthy = perNode.filter((v) => v.healthy).length;
  const healthyPercent = total > 0 ? Math.round((healthy / total) * 1000) / 10 : 0;

  const withMetrics = samples.filter(
    (s) => s.collectedAtMs !== null && Number.isFinite(s.collectedAtMs),
  ).length;

  let status: GateStatus;
  if (total === 0 || withMetrics === 0) {
    status = 'halted';
  } else {
    status = healthyPercent >= thresholds.minHealthyPercent ? 'passed' : 'failed';
  }

  return { status, total, healthy, healthyPercent, referenceTip, perNode };
}

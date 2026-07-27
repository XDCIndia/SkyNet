/**
 * Validator SLO Error Budgets + Burn-Rate Alerting — Issue #639
 *
 * Turns per-epoch sealing accountability (skynet.sealing_stats, migration
 * 106 / issue #473) into SRE-style service levels for validator uptime:
 *
 *  1. Error budgets — for a rolling compliance window (default 30 days) a
 *     validator's SLO target (default 99.5% sealed slots) implies an error
 *     budget of `assignedSlots × (1 - target)`. computeErrorBudget() reports
 *     how much of that budget the missed slots have consumed and whether it
 *     is exhausted.
 *
 *  2. Burn rate — computeBurnRate() expresses the observed error rate as a
 *     multiple of the rate the SLO permits: burn 1.0 consumes the budget in
 *     exactly the compliance window, burn 10 consumes it in 3 days.
 *
 *  3. Multi-window burn-rate alerting — evaluateBurnRateSeverity() applies
 *     the Google SRE multi-window pattern: a fast-burn page (critical) only
 *     fires when the burn rate exceeds the fast threshold over BOTH a short
 *     (~6h) and a long (~3d) window, which filters out short-lived spikes;
 *     a slow-burn ticket (warning) fires at the lower threshold. The API
 *     route upserts/resolves a deduped row in skynet.alerts (fingerprint
 *     prefix SLO_ALERT_FINGERPRINT_PREFIX) from the result.
 *
 * Windows are measured in epochs, not wall-clock time, because the input
 * data is epoch-granular: XDPoS 2.0 epochs are 900 blocks at ~2s block time
 * (EPOCH_SECONDS ≈ 1800), i.e. 48 epochs/day.
 *
 * SLO targets resolve from skynet.validator_slo_configs (migration 206) with
 * env fallbacks (getDefaultSloConfig). Pure functions over aggregate rows —
 * the API route owns querying, auth and alert writes.
 */

// ─────────────────────────────────────────────────────────────
// Epoch-window constants
// ─────────────────────────────────────────────────────────────

/** Seconds per XDPoS 2.0 epoch (900 blocks × ~2s block time). */
export const EPOCH_SECONDS = 1800;
/** Epochs per day at EPOCH_SECONDS (48). */
export const EPOCHS_PER_DAY = (24 * 3600) / EPOCH_SECONDS;
/** Fast-burn window: ~6 hours. */
export const FAST_BURN_WINDOW_EPOCHS = 12;
/** Slow-burn window: ~3 days. */
export const SLOW_BURN_WINDOW_EPOCHS = 144;

// ─────────────────────────────────────────────────────────────
// SLO configuration
// ─────────────────────────────────────────────────────────────

export interface SloConfig {
  /** Uptime target in percent, e.g. 99.5 (must be in (0, 100)). */
  targetPct: number;
  /** Rolling compliance window in days (1-90). */
  windowDays: number;
  /** Burn rate at/above which severity is critical (fast burn, "page"). */
  fastBurnThreshold: number;
  /** Burn rate at/above which severity is warning (slow burn, "ticket"). */
  slowBurnThreshold: number;
}

export const DEFAULT_SLO_TARGET_PCT = 99.5;
export const DEFAULT_SLO_WINDOW_DAYS = 30;
export const DEFAULT_FAST_BURN_THRESHOLD = 10;
export const DEFAULT_SLOW_BURN_THRESHOLD = 2;

export const MIN_WINDOW_DAYS = 1;
export const MAX_WINDOW_DAYS = 90;

function isValidTargetPct(n: number): boolean {
  return Number.isFinite(n) && n > 0 && n < 100;
}

function isValidWindowDays(n: number): boolean {
  return Number.isInteger(n) && n >= MIN_WINDOW_DAYS && n <= MAX_WINDOW_DAYS;
}

/**
 * Resolve the fallback SLO config from the environment:
 * VALIDATOR_SLO_TARGET_PCT, VALIDATOR_SLO_WINDOW_DAYS,
 * VALIDATOR_SLO_FAST_BURN, VALIDATOR_SLO_SLOW_BURN. Invalid values fall back
 * to the defaults. DB rows in skynet.validator_slo_configs take precedence
 * when present (the API route handles that).
 */
export function getDefaultSloConfig(
  env: NodeJS.ProcessEnv = process.env
): SloConfig {
  const target = Number(env.VALIDATOR_SLO_TARGET_PCT);
  const days = Number(env.VALIDATOR_SLO_WINDOW_DAYS);
  const fast = Number(env.VALIDATOR_SLO_FAST_BURN);
  const slow = Number(env.VALIDATOR_SLO_SLOW_BURN);
  return {
    targetPct: isValidTargetPct(target) ? target : DEFAULT_SLO_TARGET_PCT,
    windowDays: isValidWindowDays(days) ? days : DEFAULT_SLO_WINDOW_DAYS,
    fastBurnThreshold: Number.isFinite(fast) && fast > 0 ? fast : DEFAULT_FAST_BURN_THRESHOLD,
    slowBurnThreshold: Number.isFinite(slow) && slow > 0 ? slow : DEFAULT_SLOW_BURN_THRESHOLD,
  };
}

export interface SloOverrides {
  targetPct?: number;
  windowDays?: number;
}

/**
 * Validate raw ?target= / ?days= query params. Returns an error string when
 * either value is present but invalid, otherwise the parsed overrides.
 */
export function parseSloOverrides(
  targetRaw: string | null,
  daysRaw: string | null
): { overrides: SloOverrides; error: null } | { overrides: null; error: string } {
  const overrides: SloOverrides = {};
  if (targetRaw !== null && targetRaw !== '') {
    const target = Number(targetRaw);
    if (!isValidTargetPct(target)) {
      return { overrides: null, error: 'Invalid target — must be a percent in (0, 100)' };
    }
    overrides.targetPct = target;
  }
  if (daysRaw !== null && daysRaw !== '') {
    const days = Number(daysRaw);
    if (!isValidWindowDays(days)) {
      return {
        overrides: null,
        error: `Invalid days — must be an integer between ${MIN_WINDOW_DAYS} and ${MAX_WINDOW_DAYS}`,
      };
    }
    overrides.windowDays = days;
  }
  return { overrides, error: null };
}

// ─────────────────────────────────────────────────────────────
// Input rows (per-validator aggregates over a window of epochs)
// ─────────────────────────────────────────────────────────────

export interface SealingAggregate {
  /** Normalized lowercase 0x address. */
  masternode: string;
  assignedSlots: number;
  sealedSlots: number;
  missedSlots: number;
}

// ─────────────────────────────────────────────────────────────
// Error budget
// ─────────────────────────────────────────────────────────────

export interface ErrorBudget {
  masternode: string;
  assignedSlots: number;
  sealedSlots: number;
  missedSlots: number;
  /** Sealed share of assigned slots, 0-100; null when no assigned slots. */
  uptimePct: number | null;
  /** Missed slots the SLO permits over the window (floor of assigned × allowed rate). */
  budgetSlots: number;
  consumedSlots: number;
  remainingSlots: number;
  /** Share of the budget still available, 0-100; null when the budget is 0. */
  remainingPct: number | null;
  exhausted: boolean;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** Error rate the SLO permits, as a fraction (99.5% target → 0.005). */
export function allowedErrorRate(targetPct: number): number {
  return 1 - targetPct / 100;
}

/**
 * Compute the error-budget position for one validator over the compliance
 * window. Negative/zero inputs are clamped; a validator with no assigned
 * slots reports nulls rather than pretending to be at 100% uptime.
 */
export function computeErrorBudget(agg: SealingAggregate, config: SloConfig): ErrorBudget {
  const assigned = Math.max(0, agg.assignedSlots);
  const sealed = Math.max(0, agg.sealedSlots);
  const missed = Math.max(0, agg.missedSlots);

  const budgetSlots = Math.floor(assigned * allowedErrorRate(config.targetPct));
  const remainingSlots = budgetSlots - missed;

  return {
    masternode: agg.masternode,
    assignedSlots: assigned,
    sealedSlots: sealed,
    missedSlots: missed,
    uptimePct: assigned > 0 ? round2(((assigned - missed) / assigned) * 100) : null,
    budgetSlots,
    consumedSlots: missed,
    remainingSlots,
    remainingPct: budgetSlots > 0 ? round2((remainingSlots / budgetSlots) * 100) : null,
    exhausted: assigned > 0 && remainingSlots < 0,
  };
}

// ─────────────────────────────────────────────────────────────
// Burn rate + multi-window alerting
// ─────────────────────────────────────────────────────────────

export type BurnRateSeverity = 'ok' | 'warning' | 'critical';

/**
 * Burn rate for one window: observed error rate ÷ allowed error rate.
 * Burn 1.0 exhausts the budget in exactly the compliance window. Returns
 * null when the window has no assigned slots (nothing to judge).
 */
export function computeBurnRate(
  agg: SealingAggregate | null | undefined,
  targetPct: number
): number | null {
  if (!agg || agg.assignedSlots <= 0) return null;
  const allowed = allowedErrorRate(targetPct);
  if (allowed <= 0) return null;
  return round3((Math.max(0, agg.missedSlots) / agg.assignedSlots) / allowed);
}

/**
 * Google SRE multi-window, multi-burn-rate classification. A severity only
 * fires when BOTH the short and the long window confirm it — the long window
 * filters out short-lived spikes that a single fast window would page on.
 * A null burn (no data in that window) counts as 0: never alert on absence
 * of evidence.
 */
export function evaluateBurnRateSeverity(
  fastBurn: number | null,
  slowBurn: number | null,
  config: SloConfig
): BurnRateSeverity {
  const fast = fastBurn ?? 0;
  const slow = slowBurn ?? 0;
  if (fast >= config.fastBurnThreshold && slow >= config.fastBurnThreshold) return 'critical';
  if (fast >= config.slowBurnThreshold && slow >= config.slowBurnThreshold) return 'warning';
  return 'ok';
}

// ─────────────────────────────────────────────────────────────
// Combined per-validator status
// ─────────────────────────────────────────────────────────────

export interface ValidatorSloStatus {
  masternode: string;
  xdcAddress: string;
  budget: ErrorBudget;
  burnRate: {
    /** Burn over the fast window (~6h); null when no slots assigned there. */
    fast: number | null;
    /** Burn over the slow window (~3d); null when no slots assigned there. */
    slow: number | null;
    severity: BurnRateSeverity;
  };
}

export function computeValidatorSlo(
  window: SealingAggregate,
  fast: SealingAggregate | null,
  slow: SealingAggregate | null,
  config: SloConfig
): ValidatorSloStatus {
  const fastBurn = computeBurnRate(fast, config.targetPct);
  const slowBurn = computeBurnRate(slow, config.targetPct);
  return {
    masternode: window.masternode,
    xdcAddress: window.masternode.startsWith('0x')
      ? 'xdc' + window.masternode.slice(2)
      : window.masternode,
    budget: computeErrorBudget(window, config),
    burnRate: {
      fast: fastBurn,
      slow: slowBurn,
      severity: evaluateBurnRateSeverity(fastBurn, slowBurn, config),
    },
  };
}

// ─────────────────────────────────────────────────────────────
// Alerting helpers
// ─────────────────────────────────────────────────────────────

export const SLO_ALERT_FINGERPRINT_PREFIX = 'validator-slo-burn';
export const SLO_ALERT_RULE_TYPE = 'validator-slo-burn';

/** Dedup fingerprint for the skynet.alerts row of one validator. */
export function sloAlertFingerprint(masternode: string): string {
  return `${SLO_ALERT_FINGERPRINT_PREFIX}-${masternode}`;
}

export const SEVERITY_RANK: Record<BurnRateSeverity, number> = {
  ok: 0,
  warning: 1,
  critical: 2,
};

/** Highest severity across a set of validator statuses ('ok' when empty). */
export function worstSeverity(statuses: ValidatorSloStatus[]): BurnRateSeverity {
  let worst: BurnRateSeverity = 'ok';
  for (const s of statuses) {
    if (SEVERITY_RANK[s.burnRate.severity] > SEVERITY_RANK[worst]) {
      worst = s.burnRate.severity;
    }
  }
  return worst;
}

/**
 * Public Validator Health Scorecard — Issue #430
 *
 * Computes a composite 0-100 health score (graded A-F) per validator from
 * three public signals:
 *
 *  1. Sealing uptime (weight 60) — sealed share of assigned slots over a
 *     rolling window, from skynet.sealing_stats (migration 106). A validator
 *     with no assigned slots in the window reports `uptimePct: null` and the
 *     weight is redistributed over the remaining components — absence of
 *     evidence is never scored as 0% or 100%.
 *
 *  2. Penalty history (weight 25) — starts at 100 and loses
 *     PENALTY_EVENT_DEDUCTION points per 'penalized' transition recorded in
 *     skynet.penalty_events (migration 105) within the window; a validator
 *     sitting in the live penalized set scores 0 on this component.
 *
 *  3. Live status (weight 15) — active 100 / standby 60 / penalized 0 /
 *     unknown 50, from the XDPoS masternode set. 'unknown' (chain RPC
 *     unavailable) scores neutral so an RPC outage does not tank every
 *     validator's grade.
 *
 * Pure functions only — the API route owns querying, auth and caching, the
 * page owns rendering. Grades: A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, F < 60.
 */

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export type ValidatorChainStatus = 'active' | 'standby' | 'penalized' | 'unknown';
export type HealthGrade = 'A' | 'B' | 'C' | 'D' | 'F';

export interface SealingWindow {
  assignedSlots: number;
  sealedSlots: number;
  missedSlots: number;
}

export interface ValidatorHealthInput {
  /** Normalized lowercase 0x address. */
  masternode: string;
  /** Live status from the XDPoS masternode set; 'unknown' when the RPC is down. */
  status: ValidatorChainStatus;
  /** Sealing aggregate over the scoring window; null when no data. */
  sealing: SealingWindow | null;
  /** 'penalized' transitions recorded within the scoring window. */
  penaltyEvents: number;
  /** Currently in the live penalized set. */
  currentlyPenalized: boolean;
}

export interface HealthComponent {
  /** Component score 0-100; null only for uptime without sealing data. */
  score: number | null;
  weight: number;
  /** Human-readable explanation, shown in the scorecard UI. */
  detail: string;
}

export interface ValidatorHealthScore {
  masternode: string;
  xdcAddress: string;
  status: ValidatorChainStatus;
  /** Composite score 0-100 (one decimal). */
  score: number;
  grade: HealthGrade;
  /** Sealed share of assigned slots, 0-100; null when no assigned slots. */
  uptimePct: number | null;
  components: {
    uptime: HealthComponent;
    penalties: HealthComponent;
    status: HealthComponent;
  };
}

// ─────────────────────────────────────────────────────────────
// Tunables
// ─────────────────────────────────────────────────────────────

export const HEALTH_WEIGHTS = {
  uptime: 60,
  penalties: 25,
  status: 15,
} as const;

/** Points lost per recorded 'penalized' transition within the window. */
export const PENALTY_EVENT_DEDUCTION = 25;

export const STATUS_SCORES: Record<ValidatorChainStatus, number> = {
  active: 100,
  standby: 60,
  penalized: 0,
  unknown: 50,
};

export const GRADE_THRESHOLDS: Array<{ grade: HealthGrade; min: number }> = [
  { grade: 'A', min: 90 },
  { grade: 'B', min: 80 },
  { grade: 'C', min: 70 },
  { grade: 'D', min: 60 },
];

// ─────────────────────────────────────────────────────────────
// Scoring
// ─────────────────────────────────────────────────────────────

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Letter grade for a composite score; F below the lowest threshold. */
export function gradeForScore(score: number): HealthGrade {
  for (const { grade, min } of GRADE_THRESHOLDS) {
    if (score >= min) return grade;
  }
  return 'F';
}

/** Penalty component: 100 minus a deduction per event, floored at 0; 0 while penalized. */
export function penaltyComponentScore(penaltyEvents: number, currentlyPenalized: boolean): number {
  if (currentlyPenalized) return 0;
  return Math.max(0, 100 - Math.max(0, penaltyEvents) * PENALTY_EVENT_DEDUCTION);
}

/**
 * Composite health score for one validator. When sealing data is absent the
 * uptime weight is redistributed pro-rata over the penalty and status
 * components, so a validator is only judged on the evidence available.
 */
export function computeValidatorHealth(input: ValidatorHealthInput): ValidatorHealthScore {
  const assigned = Math.max(0, input.sealing?.assignedSlots ?? 0);
  const missed = Math.max(0, input.sealing?.missedSlots ?? 0);
  const uptimePct = input.sealing && assigned > 0 ? round2(((assigned - missed) / assigned) * 100) : null;

  const penaltyScore = penaltyComponentScore(input.penaltyEvents, input.currentlyPenalized);
  const statusScore = STATUS_SCORES[input.status] ?? STATUS_SCORES.unknown;

  const components: ValidatorHealthScore['components'] = {
    uptime: {
      score: uptimePct,
      weight: HEALTH_WEIGHTS.uptime,
      detail:
        uptimePct === null
          ? 'No assigned sealing slots in the window'
          : `Sealed ${uptimePct}% of ${assigned} assigned slots`,
    },
    penalties: {
      score: penaltyScore,
      weight: HEALTH_WEIGHTS.penalties,
      detail: input.currentlyPenalized
        ? 'Currently in the penalized set'
        : input.penaltyEvents > 0
          ? `${input.penaltyEvents} penalty event(s) in the window`
          : 'No penalty events in the window',
    },
    status: {
      score: statusScore,
      weight: HEALTH_WEIGHTS.status,
      detail:
        input.status === 'unknown'
          ? 'Live status unavailable (RPC unreachable)'
          : `Live status: ${input.status}`,
    },
  };

  // Weighted average over the components that have evidence.
  let weighted = 0;
  let weightTotal = 0;
  for (const component of Object.values(components)) {
    if (component.score === null) continue;
    weighted += component.score * component.weight;
    weightTotal += component.weight;
  }
  const score = weightTotal > 0 ? round1(weighted / weightTotal) : 0;

  return {
    masternode: input.masternode,
    xdcAddress: input.masternode.startsWith('0x') ? 'xdc' + input.masternode.slice(2) : input.masternode,
    status: input.status,
    score,
    grade: gradeForScore(score),
    uptimePct,
    components,
  };
}

// ─────────────────────────────────────────────────────────────
// Scorecard summary
// ─────────────────────────────────────────────────────────────

export interface ScorecardSummary {
  validatorCount: number;
  /** Mean composite score (one decimal); 0 when empty. */
  averageScore: number;
  gradeDistribution: Record<HealthGrade, number>;
  /** Validators graded A or B. */
  healthyCount: number;
  /** Validators graded D or F. */
  atRiskCount: number;
  /** Validators currently in the penalized set. */
  penalizedCount: number;
}

export function summarizeScorecard(scores: ValidatorHealthScore[]): ScorecardSummary {
  const gradeDistribution: Record<HealthGrade, number> = { A: 0, B: 0, C: 0, D: 0, F: 0 };
  let total = 0;
  let healthy = 0;
  let atRisk = 0;
  let penalized = 0;

  for (const s of scores) {
    gradeDistribution[s.grade]++;
    total += s.score;
    if (s.grade === 'A' || s.grade === 'B') healthy++;
    if (s.grade === 'D' || s.grade === 'F') atRisk++;
    if (s.status === 'penalized') penalized++;
  }

  return {
    validatorCount: scores.length,
    averageScore: scores.length > 0 ? round1(total / scores.length) : 0,
    gradeDistribution,
    healthyCount: healthy,
    atRiskCount: atRisk,
    penalizedCount: penalized,
  };
}

/** Best-first ordering: score descending, address ascending as tiebreaker. */
export function byScoreDescending(a: ValidatorHealthScore, b: ValidatorHealthScore): number {
  if (b.score !== a.score) return b.score - a.score;
  return a.masternode.localeCompare(b.masternode);
}

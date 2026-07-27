/**
 * Issue #689: Token unlock/vesting tracker on the dashboard timeline.
 *
 * Schedules live in skynet.token_vesting_schedules (migration 193) as
 * operator-managed configuration. Unlike the treasury watch there is no
 * poller: unlock events are derived deterministically from each schedule at
 * read time, so the timeline is always consistent with the stored config.
 *
 * Vesting model (matches the CHECK constraints in migration 193):
 *
 *   - tge_amount unlocks at start_at (token generation event).
 *   - The remainder accrues LINEARLY over [start_at, end_at].
 *   - Payout cadence is `interval`: 'once' releases the whole remainder at
 *     end_at; 'monthly'/'quarterly' release the accrued amount at each step.
 *   - A cliff delays the first payout: nothing beyond the TGE amount is
 *     released before cliff_at; at the cliff everything accrued since
 *     start_at unlocks at once, then steps continue from the cliff.
 *
 * Amounts are raw smallest units carried as decimal strings (BigInt math —
 * no float dust), interpreted with the schedule's `decimals` for display.
 * All functions in this module are pure; DB access stays in the API routes.
 */

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export type VestingInterval = 'once' | 'monthly' | 'quarterly';

export interface VestingSchedule {
  id: number;
  tokenSymbol: string;
  label: string;
  chainId: number;
  /** Token decimals used to interpret the raw amounts for display. */
  decimals: number;
  /** Raw smallest units, decimal string. */
  totalAmount: string;
  /** Raw smallest units unlocked at start_at. */
  tgeAmount: string;
  /** ISO timestamps. */
  startAt: string;
  cliffAt: string | null;
  endAt: string;
  interval: VestingInterval;
  notes: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export type UnlockKind = 'tge' | 'cliff' | 'vest';

export interface UnlockEvent {
  scheduleId: number;
  tokenSymbol: string;
  label: string;
  kind: UnlockKind;
  /** ISO timestamp of the unlock. */
  unlockAt: string;
  /** Raw smallest units released at this event, decimal string. */
  amount: string;
}

// ─────────────────────────────────────────────────────────────
// Row mapping (SELECT-list order must match)
// ─────────────────────────────────────────────────────────────

export const TOKEN_VESTING_COLUMNS = `
  id, token_symbol, label, chain_id, decimals, total_amount, tge_amount,
  start_at, cliff_at, end_at, interval, notes, is_active, created_at, updated_at
`;

function toIso(value: unknown): string | null {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function rowToSchedule(r: any): VestingSchedule {
  return {
    id: Number(r.id),
    tokenSymbol: String(r.token_symbol),
    label: String(r.label),
    chainId: Number(r.chain_id),
    decimals: Number(r.decimals ?? 18),
    totalAmount: r.total_amount != null ? String(r.total_amount) : '0',
    tgeAmount: r.tge_amount != null ? String(r.tge_amount) : '0',
    startAt: toIso(r.start_at) ?? '',
    cliffAt: toIso(r.cliff_at),
    endAt: toIso(r.end_at) ?? '',
    interval: (['once', 'monthly', 'quarterly'].includes(r.interval)
      ? r.interval
      : 'monthly') as VestingInterval,
    notes: r.notes ?? null,
    isActive: Boolean(r.is_active),
    createdAt: toIso(r.created_at) ?? '',
    updatedAt: toIso(r.updated_at) ?? '',
  };
}

// ─────────────────────────────────────────────────────────────
// Amount parsing / formatting
// ─────────────────────────────────────────────────────────────

/**
 * Convert a whole-token amount ('1234.5') to raw smallest units using the
 * token's decimals. Returns null on malformed input, negative amounts, or
 * more fractional digits than the decimals allow. BigInt math — no float
 * dust.
 */
export function tokenToRaw(amount: string | number, decimals: number): string | null {
  const text = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;

  const [whole = '', frac = ''] = text.split('.');
  if (frac.length > decimals) return null;
  const raw = BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
  return raw.toString(10);
}

/**
 * Format raw smallest units as a human-readable whole-token string with
 * thousand separators, trimming trailing fractional zeros. Never throws.
 */
export function formatTokenAmount(raw: string, decimals: number): string {
  try {
    const value = BigInt(raw);
    if (decimals <= 0) return value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const scale = 10n ** BigInt(decimals);
    const whole = value / scale;
    const frac = (value % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
    const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return frac === '' ? wholeStr : `${wholeStr}.${frac}`;
  } catch {
    return '—';
  }
}

// ─────────────────────────────────────────────────────────────
// Vesting math — pure functions
// ─────────────────────────────────────────────────────────────

/** Add `months` to a timestamp, staying in UTC. */
function addMonths(ms: number, months: number): number {
  const d = new Date(ms);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.getTime();
}

function stepMonths(interval: VestingInterval): number {
  return interval === 'quarterly' ? 3 : 1;
}

/**
 * Linear accrual over [startMs, endMs]: fraction of the vesting (non-TGE)
 * amount accrued at `atMs`, clamped to [0, 1] and returned as
 * { numerator, denominator } so callers can multiply with BigInt exactly.
 */
export function vestedFraction(
  startMs: number,
  endMs: number,
  atMs: number
): { numerator: bigint; denominator: bigint } {
  if (endMs <= startMs) {
    return atMs >= endMs
      ? { numerator: 1n, denominator: 1n }
      : { numerator: 0n, denominator: 1n };
  }
  if (atMs <= startMs) return { numerator: 0n, denominator: 1n };
  if (atMs >= endMs) return { numerator: 1n, denominator: 1n };
  return {
    numerator: BigInt(Math.floor(atMs - startMs)),
    denominator: BigInt(Math.floor(endMs - startMs)),
  };
}

/** Amount of the vesting remainder accrued at `atMs` (excludes TGE). */
function accruedAt(remaining: bigint, startMs: number, endMs: number, atMs: number): bigint {
  const { numerator, denominator } = vestedFraction(startMs, endMs, atMs);
  return (remaining * numerator) / denominator;
}

/**
 * Compute the full unlock timeline for one schedule: the TGE event plus the
 * vest events according to interval/cliff. Every event amount is the delta
 * of the linear accrual since the previous event, so the events sum exactly
 * to total_amount. Zero-amount events are dropped.
 */
export function computeUnlockEvents(schedule: VestingSchedule): UnlockEvent[] {
  const total = BigInt(schedule.totalAmount || '0');
  const tge = BigInt(schedule.tgeAmount || '0');
  if (total <= 0n || tge < 0n || tge > total) return [];

  const startMs = Date.parse(schedule.startAt);
  const endMs = Date.parse(schedule.endAt);
  const cliffMs = schedule.cliffAt != null ? Date.parse(schedule.cliffAt) : null;
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return [];

  const base = { scheduleId: schedule.id, tokenSymbol: schedule.tokenSymbol, label: schedule.label };
  const events: UnlockEvent[] = [];
  if (tge > 0n) {
    events.push({ ...base, kind: 'tge', unlockAt: new Date(startMs).toISOString(), amount: tge.toString(10) });
  }

  const remaining = total - tge;
  if (remaining === 0n) return events;

  // Degenerate window or a single-shot schedule: everything left at end_at.
  if (endMs <= startMs || schedule.interval === 'once') {
    const at = cliffMs != null && cliffMs > endMs ? cliffMs : endMs;
    events.push({
      ...base,
      kind: cliffMs != null && cliffMs >= endMs ? 'cliff' : 'vest',
      unlockAt: new Date(at).toISOString(),
      amount: remaining.toString(10),
    });
    return events;
  }

  // Payout times: regular steps from start, plus the cliff, plus end_at.
  const step = stepMonths(schedule.interval);
  const times = new Set<number>();
  for (let t = addMonths(startMs, step); t < endMs; t = addMonths(t, step)) {
    if (cliffMs == null || t >= cliffMs) times.add(t);
  }
  if (cliffMs != null && cliffMs > startMs && cliffMs < endMs) times.add(cliffMs);
  times.add(endMs);

  const sorted = [...times].filter((t) => t > startMs).sort((a, b) => a - b);
  let prevAccrued = 0n;
  for (const t of sorted) {
    const accrued = accruedAt(remaining, startMs, endMs, t);
    const amount = accrued - prevAccrued;
    prevAccrued = accrued;
    if (amount <= 0n) continue;
    events.push({
      ...base,
      kind: cliffMs != null && t === cliffMs ? 'cliff' : 'vest',
      unlockAt: new Date(t).toISOString(),
      amount: amount.toString(10),
    });
  }
  return events;
}

/**
 * Amount actually released at `atMs` (TGE + all unlock events whose time has
 * passed). Distinct from linear accrual: before the cliff, accrual grows but
 * nothing is released yet.
 */
export function unlockedAmountAt(schedule: VestingSchedule, atMs: number): string {
  let unlocked = 0n;
  for (const event of computeUnlockEvents(schedule)) {
    if (Date.parse(event.unlockAt) <= atMs) unlocked += BigInt(event.amount);
  }
  return unlocked.toString(10);
}

/** Merge the events of many schedules into one timeline, ascending by time. */
export function buildTimeline(schedules: VestingSchedule[]): UnlockEvent[] {
  return schedules
    .flatMap(computeUnlockEvents)
    .sort((a, b) => Date.parse(a.unlockAt) - Date.parse(b.unlockAt));
}

export interface TokenUnlockSummary {
  tokenSymbol: string;
  /** Raw units across active schedules of this token. */
  totalAmount: string;
  unlockedAmount: string;
  lockedAmount: string;
  /** Next upcoming unlock across active schedules; null when fully vested. */
  nextUnlockAt: string | null;
  nextUnlockAmount: string | null;
}

/** Per-token totals across the given schedules at `nowMs`. */
export function summarizeByToken(schedules: VestingSchedule[], nowMs: number): TokenUnlockSummary[] {
  const byToken = new Map<string, { total: bigint; unlocked: bigint; next: { at: number; amount: bigint } | null }>();

  for (const schedule of schedules) {
    let acc = byToken.get(schedule.tokenSymbol);
    if (!acc) {
      acc = { total: 0n, unlocked: 0n, next: null };
      byToken.set(schedule.tokenSymbol, acc);
    }
    acc.total += BigInt(schedule.totalAmount || '0');
    acc.unlocked += BigInt(unlockedAmountAt(schedule, nowMs));
    for (const event of computeUnlockEvents(schedule)) {
      const at = Date.parse(event.unlockAt);
      if (at > nowMs && (acc.next == null || at < acc.next.at)) {
        acc.next = { at, amount: BigInt(event.amount) };
      }
    }
  }

  return [...byToken.entries()]
    .map(([tokenSymbol, acc]) => ({
      tokenSymbol,
      totalAmount: acc.total.toString(10),
      unlockedAmount: acc.unlocked.toString(10),
      lockedAmount: (acc.total - acc.unlocked).toString(10),
      nextUnlockAt: acc.next != null ? new Date(acc.next.at).toISOString() : null,
      nextUnlockAmount: acc.next != null ? acc.next.amount.toString(10) : null,
    }))
    .sort((a, b) => a.tokenSymbol.localeCompare(b.tokenSymbol));
}

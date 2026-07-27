/**
 * On-call rotations and schedules for XDC SkyNet
 * Issue #637: layered round-robin rotations + PTO/swap overrides.
 *
 * Table-driven via migration 208 (skynet.oncall_schedules / oncall_layers /
 * oncall_overrides). "Who is on call now" is computed, never stored:
 *
 *   1. An override whose [starts_at, ends_at) window covers the instant wins
 *      (most recently started first) — overrides expire automatically.
 *   2. Otherwise the highest-index started layer rotates its participants
 *      round-robin. The rotation index advances once per handoff — derived
 *      from the handoff instant, never incremented per query.
 *   3. Handoffs are computed in the schedule's IANA time zone as wall-clock
 *      times, so a weekly "Friday 09:00 America/New_York" handoff stays at
 *      09:00 local across DST transitions.
 *
 * Alert routing: an alert_channels row of type 'oncall_schedule'
 * (config { scheduleId }) resolves the active member at fire time and
 * forwards to that member's contact target — see deliverToOnCallSchedule,
 * wired into the escalation sweep in lib/alert-escalation.ts.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { sendTelegramAlert, sendWebhookAlertDurable } from '@/lib/alert-delivery';
import {
  deliverToOnCallChannel,
  type AlertDriverPayload,
} from '@/lib/alert-drivers';

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export type RotationType = 'daily' | 'weekly' | 'custom';

/** A contact target reused from the on-call channel drivers (#497). */
export interface OnCallContact {
  type: 'telegram' | 'webhook' | 'slack' | 'discord' | 'pagerduty' | 'opsgenie';
  [key: string]: unknown;
}

export interface OnCallParticipant {
  user: string;
  contact?: OnCallContact;
}

export interface OnCallSchedule {
  id: number;
  name: string;
  description: string | null;
  timeZone: string;
  isActive: boolean;
}

export interface OnCallLayer {
  id?: number;
  scheduleId?: number;
  layerIndex: number;
  rotationType: RotationType;
  participants: OnCallParticipant[];
  startAt: Date | string;
  /** Only meaningful for rotation_type 'custom'; daily=1, weekly=7. */
  handoffIntervalDays?: number;
}

export interface OnCallOverride {
  id?: number;
  scheduleId?: number;
  userRef: string;
  startsAt: Date | string;
  endsAt: Date | string;
  reason?: string | null;
}

export interface ResolvedOnCall {
  /** null when no override applies and no layer has started yet. */
  participant: OnCallParticipant | null;
  source: 'override' | 'layer' | 'none';
  layerIndex: number | null;
  /** Round-robin position of the current shift (0-based). */
  shiftIndex: number | null;
  shiftStartAt: Date | null;
  /** Next rotation handoff, or the override's ends_at while one is active. */
  nextHandoffAt: Date | null;
  override: OnCallOverride | null;
}

export interface UpcomingShift {
  participant: OnCallParticipant;
  layerIndex: number;
  shiftIndex: number;
  startsAt: Date;
  endsAt: Date;
  /** Set when an override replaces the base member at the shift start. */
  overriddenBy: string | null;
}

const DAY_MS = 86_400_000;

// ─────────────────────────────────────────────────────────────
// Time-zone math (Intl-only, no tz dependency)
// ─────────────────────────────────────────────────────────────

/**
 * Offset (ms) of `timeZone` ahead of UTC at instant `at`, derived from the
 * wall clock Intl reports. Milliseconds are stripped — formatToParts has
 * second resolution.
 */
function tzOffsetMs(timeZone: string, at: Date): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts: Record<string, number> = {};
  for (const part of dtf.formatToParts(at)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const wallAsUtc = Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!
  );
  return wallAsUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** Wall-clock time of `at` in `timeZone`, expressed as a UTC-epoch ms. */
function wallMsOf(timeZone: string, at: Date): number {
  return at.getTime() + tzOffsetMs(timeZone, at);
}

/**
 * UTC instant whose wall-clock reading in `timeZone` is `wallMs`. Iterative
 * offset refinement; converges in ≤3 steps for real IANA zones. In the
 * fall-back overlap the ambiguous wall time resolves deterministically to
 * one of the two instants — acceptable for handoff boundaries.
 */
function utcFromWallMs(timeZone: string, wallMs: number): number {
  let guess = wallMs;
  for (let i = 0; i < 3; i++) {
    guess = wallMs - tzOffsetMs(timeZone, new Date(guess));
  }
  return guess;
}

/** True when `tz` is a valid IANA time-zone name. */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────
// Pure rotation logic (unit-tested)
// ─────────────────────────────────────────────────────────────

/** Handoff cadence in days: daily=1, weekly=7, custom=handoffIntervalDays. */
export function handoffIntervalDays(layer: OnCallLayer): number {
  switch (layer.rotationType) {
    case 'daily':
      return 1;
    case 'weekly':
      return 7;
    default: {
      const days = Math.floor(Number(layer.handoffIntervalDays ?? 1));
      return Number.isFinite(days) && days > 0 ? days : 1;
    }
  }
}

/**
 * UTC instant of handoff number `k` (0 = the layer's start_at). Handoffs sit
 * at start_at + k·interval in the schedule zone's wall clock, keeping the
 * local time-of-day constant across DST.
 */
export function handoffInstant(
  layer: OnCallLayer,
  timeZone: string,
  k: number
): Date {
  const startWall = wallMsOf(timeZone, new Date(layer.startAt));
  return new Date(
    utcFromWallMs(timeZone, startWall + k * handoffIntervalDays(layer) * DAY_MS)
  );
}

/**
 * Current round-robin shift index: the number of handoffs elapsed since
 * start_at, so the index advances once per handoff regardless of how often
 * it is queried. -1 when the layer has not started yet.
 */
export function shiftIndexAt(
  layer: OnCallLayer,
  timeZone: string,
  at: Date
): number {
  const startUtc = new Date(layer.startAt).getTime();
  if (at.getTime() < startUtc) return -1;

  // Fast estimate from absolute time, then correct around DST boundaries —
  // handoff instants are not evenly spaced in UTC across transitions.
  let k = Math.floor((at.getTime() - startUtc) / (handoffIntervalDays(layer) * DAY_MS));
  if (k < 0) k = 0;
  while (handoffInstant(layer, timeZone, k + 1).getTime() <= at.getTime()) k++;
  while (k > 0 && handoffInstant(layer, timeZone, k).getTime() > at.getTime()) k--;
  return k;
}

function toDate(v: Date | string): Date {
  return v instanceof Date ? v : new Date(v);
}

/**
 * Resolve who is on call at `at`.
 *
 * Overrides (PTO/swap) whose window covers `at` take precedence over every
 * base layer; the most recently started override wins when several overlap.
 * Among layers, the highest layer_index that has started (start_at ≤ at)
 * determines the member; its participants rotate round-robin per handoff.
 */
export function resolveOnCall(
  schedule: Pick<OnCallSchedule, 'timeZone'>,
  layers: OnCallLayer[],
  overrides: OnCallOverride[],
  at: Date
): ResolvedOnCall {
  const none: ResolvedOnCall = {
    participant: null,
    source: 'none',
    layerIndex: null,
    shiftIndex: null,
    shiftStartAt: null,
    nextHandoffAt: null,
    override: null,
  };

  const activeOverride = overrides
    .filter((o) => toDate(o.startsAt).getTime() <= at.getTime() && at.getTime() < toDate(o.endsAt).getTime())
    .sort((a, b) => toDate(b.startsAt).getTime() - toDate(a.startsAt).getTime())[0];

  if (activeOverride) {
    return {
      participant: { user: activeOverride.userRef },
      source: 'override',
      layerIndex: null,
      shiftIndex: null,
      shiftStartAt: toDate(activeOverride.startsAt),
      nextHandoffAt: toDate(activeOverride.endsAt),
      override: activeOverride,
    };
  }

  const winningLayer = layers
    .filter(
      (l) =>
        l.participants.length > 0 &&
        toDate(l.startAt).getTime() <= at.getTime()
    )
    .sort((a, b) => b.layerIndex - a.layerIndex)[0];

  if (!winningLayer) return none;

  const k = shiftIndexAt(winningLayer, schedule.timeZone, at);
  if (k < 0) return none;

  return {
    participant:
      winningLayer.participants[k % winningLayer.participants.length] ?? null,
    source: 'layer',
    layerIndex: winningLayer.layerIndex,
    shiftIndex: k,
    shiftStartAt: handoffInstant(winningLayer, schedule.timeZone, k),
    nextHandoffAt: handoffInstant(winningLayer, schedule.timeZone, k + 1),
    override: null,
  };
}

/**
 * Upcoming shifts for the schedule's winning layer, starting with the shift
 * covering `fromAt`. Overrides active at a shift's start replace the base
 * member (annotated via overriddenBy). Returns [] when no layer has started.
 */
export function listUpcomingShifts(
  schedule: Pick<OnCallSchedule, 'timeZone'>,
  layers: OnCallLayer[],
  overrides: OnCallOverride[],
  fromAt: Date,
  count: number
): UpcomingShift[] {
  const winningLayer = layers
    .filter((l) => l.participants.length > 0)
    .sort((a, b) => b.layerIndex - a.layerIndex)[0];
  if (!winningLayer || count <= 0) return [];

  const firstK = Math.max(0, shiftIndexAt(winningLayer, schedule.timeZone, fromAt));
  const shifts: UpcomingShift[] = [];

  for (let k = firstK; k < firstK + count; k++) {
    const startsAt = handoffInstant(winningLayer, schedule.timeZone, k);
    const override = overrides
      .filter(
        (o) =>
          toDate(o.startsAt).getTime() <= startsAt.getTime() &&
          startsAt.getTime() < toDate(o.endsAt).getTime()
      )
      .sort((a, b) => toDate(b.startsAt).getTime() - toDate(a.startsAt).getTime())[0];

    shifts.push({
      participant: override
        ? { user: override.userRef }
        : winningLayer.participants[k % winningLayer.participants.length]!,
      layerIndex: winningLayer.layerIndex,
      shiftIndex: k,
      startsAt,
      endsAt: handoffInstant(winningLayer, schedule.timeZone, k + 1),
      overriddenBy: override ? override.userRef : null,
    });
  }
  return shifts;
}

// ─────────────────────────────────────────────────────────────
// Input validation (shared by the API routes)
// ─────────────────────────────────────────────────────────────

/** Normalize/validate a participants list. Returns an error string or null. */
export function validateParticipants(input: unknown): string | null {
  if (!Array.isArray(input)) return 'participants must be an array';
  if (input.length === 0) return 'participants must not be empty';
  for (const p of input) {
    if (typeof p === 'string') {
      if (!p.trim()) return 'participant user refs must be non-empty strings';
      continue;
    }
    if (!p || typeof p !== 'object') return 'each participant must be a string or an object';
    const participant = p as Record<string, unknown>;
    if (typeof participant.user !== 'string' || !participant.user.trim()) {
      return 'each participant object needs a non-empty user';
    }
    if (participant.contact !== undefined) {
      const contact = participant.contact as Record<string, unknown> | null;
      if (!contact || typeof contact !== 'object' || typeof contact.type !== 'string') {
        return 'participant contact needs a type';
      }
      if (!['telegram', 'webhook', 'slack', 'discord', 'pagerduty', 'opsgenie'].includes(contact.type)) {
        return `unsupported contact type "${String(contact.type)}"`;
      }
    }
  }
  return null;
}

export interface LayerInput {
  rotationType?: unknown;
  participants?: unknown;
  startAt?: unknown;
  handoffIntervalDays?: unknown;
}

/** Validate one layer from a request body. Returns an error string or null. */
export function validateLayerInput(layer: LayerInput, index: number): string | null {
  const rotationType = layer.rotationType ?? 'weekly';
  if (!['daily', 'weekly', 'custom'].includes(String(rotationType))) {
    return `layers[${index}].rotationType must be daily, weekly or custom`;
  }
  const participantsError = validateParticipants(layer.participants);
  if (participantsError) return `layers[${index}]: ${participantsError}`;
  if (layer.startAt === undefined || Number.isNaN(new Date(layer.startAt as any).getTime())) {
    return `layers[${index}].startAt must be a valid timestamp`;
  }
  if (rotationType === 'custom') {
    const days = Number(layer.handoffIntervalDays);
    if (!Number.isInteger(days) || days <= 0) {
      return `layers[${index}].handoffIntervalDays must be a positive integer for custom rotations`;
    }
  }
  return null;
}

export interface ScheduleInput {
  name?: unknown;
  description?: unknown;
  timeZone?: unknown;
  layers?: unknown;
}

/** Validate a schedule create/patch body. Returns an error string or null. */
export function validateScheduleInput(body: ScheduleInput, partial = false): string | null {
  if (!partial || body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim()) return 'name is required';
  }
  if (body.timeZone !== undefined) {
    if (typeof body.timeZone !== 'string' || !isValidTimeZone(body.timeZone)) {
      return `timeZone must be a valid IANA time zone (got "${String(body.timeZone)}")`;
    }
  }
  if (body.layers !== undefined) {
    if (!Array.isArray(body.layers) || body.layers.length === 0) {
      return 'layers must be a non-empty array';
    }
    for (let i = 0; i < body.layers.length; i++) {
      const err = validateLayerInput(body.layers[i] as LayerInput, i);
      if (err) return err;
    }
  } else if (!partial) {
    return 'layers is required';
  }
  return null;
}

/** Validate an override create body. Returns an error string or null. */
export function validateOverrideInput(body: {
  userRef?: unknown;
  startsAt?: unknown;
  endsAt?: unknown;
}): string | null {
  if (typeof body.userRef !== 'string' || !body.userRef.trim()) return 'userRef is required';
  const starts = new Date(body.startsAt as any).getTime();
  const ends = new Date(body.endsAt as any).getTime();
  if (Number.isNaN(starts)) return 'startsAt must be a valid timestamp';
  if (Number.isNaN(ends)) return 'endsAt must be a valid timestamp';
  if (ends <= starts) return 'endsAt must be after startsAt';
  return null;
}

// ─────────────────────────────────────────────────────────────
// Row mapping
// ─────────────────────────────────────────────────────────────

function mapSchedule(row: any): OnCallSchedule {
  return {
    id: Number(row.id),
    name: row.name,
    description: row.description ?? null,
    timeZone: row.time_zone || 'UTC',
    isActive: row.is_active !== false,
  };
}

function mapLayer(row: any): OnCallLayer {
  const participants = Array.isArray(row.participants) ? row.participants : [];
  return {
    id: Number(row.id),
    scheduleId: Number(row.schedule_id),
    layerIndex: Number(row.layer_index),
    rotationType: row.rotation_type as RotationType,
    participants: participants.map((p: any) =>
      typeof p === 'string' ? { user: p } : { user: String(p.user), contact: p.contact }
    ),
    startAt: row.start_at,
    handoffIntervalDays: Number(row.handoff_interval_days ?? 7),
  };
}

function mapOverride(row: any): OnCallOverride {
  return {
    id: Number(row.id),
    scheduleId: Number(row.schedule_id),
    userRef: row.user_ref,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    reason: row.reason ?? null,
  };
}

// ─────────────────────────────────────────────────────────────
// Database access (migration 208)
// ─────────────────────────────────────────────────────────────

export interface CreateScheduleInput {
  name: string;
  description?: string | null;
  timeZone?: string;
  layers: Array<{
    rotationType: RotationType;
    participants: OnCallParticipant[];
    startAt: string;
    handoffIntervalDays?: number;
  }>;
}

export interface UpdateScheduleInput {
  name?: string;
  description?: string | null;
  timeZone?: string;
  isActive?: boolean;
  /** When present, replaces all layers wholesale. */
  layers?: CreateScheduleInput['layers'];
}

export async function listSchedules(): Promise<
  Array<OnCallSchedule & { layers: OnCallLayer[] }>
> {
  const result = await query(
    `SELECT s.id, s.name, s.description, s.time_zone, s.is_active,
            COALESCE(
              json_agg(
                json_build_object(
                  'id', l.id, 'schedule_id', l.schedule_id,
                  'layer_index', l.layer_index, 'rotation_type', l.rotation_type,
                  'participants', l.participants, 'start_at', l.start_at,
                  'handoff_interval_days', l.handoff_interval_days
                ) ORDER BY l.layer_index
              ) FILTER (WHERE l.id IS NOT NULL),
              '[]'
            ) AS layers
     FROM skynet.oncall_schedules s
     LEFT JOIN skynet.oncall_layers l ON l.schedule_id = s.id
     GROUP BY s.id
     ORDER BY s.name`
  );
  return result.rows.map((row: any) => ({
    ...mapSchedule(row),
    layers: (row.layers as any[]).map(mapLayer),
  }));
}

export async function getSchedule(
  id: number
): Promise<(OnCallSchedule & { layers: OnCallLayer[]; overrides: OnCallOverride[] }) | null> {
  const scheduleRes = await query(
    `SELECT id, name, description, time_zone, is_active
     FROM skynet.oncall_schedules WHERE id = $1`,
    [id]
  );
  if (scheduleRes.rows.length === 0) return null;

  const [layersRes, overridesRes] = await Promise.all([
    query(
      `SELECT id, schedule_id, layer_index, rotation_type, participants, start_at, handoff_interval_days
       FROM skynet.oncall_layers WHERE schedule_id = $1 ORDER BY layer_index`,
      [id]
    ),
    query(
      `SELECT id, schedule_id, user_ref, starts_at, ends_at, reason
       FROM skynet.oncall_overrides
       WHERE schedule_id = $1 AND ends_at > NOW()
       ORDER BY starts_at`,
      [id]
    ),
  ]);

  return {
    ...mapSchedule(scheduleRes.rows[0]),
    layers: layersRes.rows.map(mapLayer),
    overrides: overridesRes.rows.map(mapOverride),
  };
}

async function insertLayers(scheduleId: number, layers: CreateScheduleInput['layers']) {
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i]!;
    await query(
      `INSERT INTO skynet.oncall_layers
         (schedule_id, layer_index, rotation_type, participants, start_at, handoff_interval_days)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        scheduleId,
        i,
        layer.rotationType,
        JSON.stringify(layer.participants),
        layer.startAt,
        layer.rotationType === 'custom'
          ? Math.floor(Number(layer.handoffIntervalDays))
          : layer.rotationType === 'daily'
            ? 1
            : 7,
      ]
    );
  }
}

export async function createSchedule(
  input: CreateScheduleInput
): Promise<OnCallSchedule & { layers: OnCallLayer[] }> {
  const result = await query(
    `INSERT INTO skynet.oncall_schedules (name, description, time_zone)
     VALUES ($1, $2, $3)
     RETURNING id, name, description, time_zone, is_active`,
    [input.name.trim(), input.description ?? null, input.timeZone ?? 'UTC']
  );
  const schedule = mapSchedule(result.rows[0]);
  await insertLayers(schedule.id, input.layers);
  return { ...schedule, layers: (await getSchedule(schedule.id))?.layers ?? [] };
}

export async function updateSchedule(
  id: number,
  patch: UpdateScheduleInput
): Promise<(OnCallSchedule & { layers: OnCallLayer[] }) | null> {
  const fields: string[] = [];
  const params: unknown[] = [];
  const set = (column: string, value: unknown) => {
    params.push(value);
    fields.push(`${column} = $${params.length}`);
  };

  if (patch.name !== undefined) set('name', patch.name.trim());
  if (patch.description !== undefined) set('description', patch.description);
  if (patch.timeZone !== undefined) set('time_zone', patch.timeZone);
  if (patch.isActive !== undefined) set('is_active', patch.isActive);

  if (fields.length > 0) {
    params.push(id);
    const result = await query(
      `UPDATE skynet.oncall_schedules
       SET ${fields.join(', ')}, updated_at = NOW()
       WHERE id = $${params.length}
       RETURNING id`,
      params
    );
    if (result.rows.length === 0) return null;
  } else if (patch.layers === undefined) {
    // Nothing to change — still confirm the schedule exists.
    const exists = await query(`SELECT id FROM skynet.oncall_schedules WHERE id = $1`, [id]);
    if (exists.rows.length === 0) return null;
  }

  if (patch.layers !== undefined) {
    await query(`DELETE FROM skynet.oncall_layers WHERE schedule_id = $1`, [id]);
    await insertLayers(id, patch.layers);
  }

  const schedule = await getSchedule(id);
  return schedule ? { ...schedule, layers: schedule.layers } : null;
}

export async function deleteSchedule(id: number): Promise<boolean> {
  const result = await query(
    `DELETE FROM skynet.oncall_schedules WHERE id = $1 RETURNING id`,
    [id]
  );
  return result.rows.length > 0;
}

export async function listOverrides(scheduleId: number): Promise<OnCallOverride[]> {
  const result = await query(
    `SELECT id, schedule_id, user_ref, starts_at, ends_at, reason
     FROM skynet.oncall_overrides
     WHERE schedule_id = $1 AND ends_at > NOW()
     ORDER BY starts_at`,
    [scheduleId]
  );
  return result.rows.map(mapOverride);
}

export async function createOverride(
  scheduleId: number,
  input: { userRef: string; startsAt: string; endsAt: string; reason?: string | null }
): Promise<OnCallOverride> {
  const result = await query(
    `INSERT INTO skynet.oncall_overrides (schedule_id, user_ref, starts_at, ends_at, reason)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, schedule_id, user_ref, starts_at, ends_at, reason`,
    [scheduleId, input.userRef.trim(), input.startsAt, input.endsAt, input.reason ?? null]
  );
  return mapOverride(result.rows[0]);
}

export async function deleteOverride(scheduleId: number, overrideId: number): Promise<boolean> {
  const result = await query(
    `DELETE FROM skynet.oncall_overrides WHERE id = $1 AND schedule_id = $2 RETURNING id`,
    [overrideId, scheduleId]
  );
  return result.rows.length > 0;
}

/**
 * Current on-call resolution for one schedule: active member, next handoff,
 * and the upcoming shift timeline — the payload behind
 * GET /api/v1/oncall/schedules/:id/current.
 */
export async function getCurrentOnCall(
  scheduleId: number,
  at: Date = new Date()
): Promise<{
  schedule: OnCallSchedule;
  current: ResolvedOnCall;
  upcoming: UpcomingShift[];
} | null> {
  const schedule = await getSchedule(scheduleId);
  if (!schedule) return null;
  return {
    schedule: { ...schedule },
    current: resolveOnCall(schedule, schedule.layers, schedule.overrides, at),
    upcoming: listUpcomingShifts(schedule, schedule.layers, schedule.overrides, at, 10),
  };
}

// ─────────────────────────────────────────────────────────────
// Alert routing: 'oncall_schedule' channel type (#637 + #497)
// ─────────────────────────────────────────────────────────────

/**
 * Resolve the active rotation member at fire time and forward the alert to
 * their contact target. Wired as the 'oncall_schedule' channel type in the
 * escalation sweep (lib/alert-escalation.ts); unacknowledged alerts then
 * chain through the #497 escalation policy like any other channel.
 *
 * Channel config: { scheduleId } (snake_case tolerated). Participant contact
 * config reuses the #497 driver shapes: slack/discord { webhookUrl },
 * pagerduty { routingKey }, opsgenie { apiKey, region? }, telegram
 * { botToken, chatId }, webhook { url, secret? }.
 *
 * Never throws — a schedule with no active member or no contact target
 * reports false so the sweep counts it as a delivery failure.
 */
export async function deliverToOnCallSchedule(
  config: Record<string, any>,
  payload: AlertDriverPayload,
  channelId?: string
): Promise<boolean> {
  try {
    const scheduleId = Number(config.scheduleId ?? config.schedule_id);
    if (!Number.isInteger(scheduleId) || scheduleId <= 0) return false;

    const resolved = await getCurrentOnCall(scheduleId);
    const participant = resolved?.current.participant;
    if (!resolved || !participant) {
      logger.warn('[OnCall] no active member for schedule — alert not routed', {
        scheduleId,
      });
      return false;
    }

    const contact = participant.contact;
    if (!contact?.type) {
      logger.warn('[OnCall] active member has no contact target — alert not routed', {
        scheduleId,
        user: participant.user,
      });
      return false;
    }

    const routedPayload: AlertDriverPayload = {
      ...payload,
      title: `[ON-CALL ${participant.user}] ${payload.title}`,
    };

    switch (contact.type) {
      case 'telegram': {
        const token = (contact.botToken ?? contact.bot_token) as string | undefined;
        const chatId = (contact.chatId ?? contact.chat_id) as string | undefined;
        if (!token || !chatId) return false;
        const text =
          `📟 <b>ON-CALL ${payload.severity.toUpperCase()}</b> (${participant.user}): <b>${payload.title}</b>\n` +
          (payload.nodeName ? `<b>Node:</b> ${payload.nodeName}\n` : '') +
          (payload.message ? `\n${payload.message}\n` : '');
        return sendTelegramAlert(token, chatId, text);
      }
      case 'webhook': {
        const url = contact.url as string | undefined;
        if (!url) return false;
        return sendWebhookAlertDurable(
          url,
          {
            event: 'alert_oncall',
            alert: payload,
            oncall: {
              schedule_id: scheduleId,
              schedule: resolved.schedule.name,
              user: participant.user,
              source: resolved.current.source,
              next_handoff_at: resolved.current.nextHandoffAt,
            },
            timestamp: new Date().toISOString(),
          },
          contact.secret as string | undefined,
          channelId
        );
      }
      case 'slack':
      case 'discord':
      case 'pagerduty':
      case 'opsgenie':
        return deliverToOnCallChannel(contact.type, contact, routedPayload);
      default:
        return false;
    }
  } catch (err) {
    logger.error('[OnCall] routing failed', err instanceof Error ? err : new Error(String(err)));
    return false;
  }
}

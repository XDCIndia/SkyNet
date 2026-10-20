/**
 * Scheduled Operator Reports — Issue #740
 *
 * Monthly PDF/email SLA + rewards digest per operator.
 *
 * Data model (migration 167):
 *  - skynet.operator_report_subscriptions: one row per (operator, email)
 *    delivery target — schedule ('monthly'), day_of_month (UTC day the
 *    previous month's report is generated), and the uptime SLA target each
 *    masternode section is measured against.
 *  - skynet.operator_reports: one row per subscription and reporting period,
 *    holding the rendered PDF (BYTEA) and structured summary (JSONB) so
 *    delivery retries re-send the same artifact instead of recomputing it.
 *    Generation is idempotent via the (subscription_id, period_start,
 *    period_end) unique key.
 *
 * Report content, per masternode (nodes attributed to the operator via
 * skynet.operator_attributions, migration 160):
 *  - Uptime vs SLA target: availability measured in the same 5-minute
 *    occupancy buckets as the SLA engine (lib/sla.ts) over the period.
 *  - Rewards: skynet.reward_ledger rows (Epic #477) for the node's coinbase
 *    recorded during the period. NOTE: the ledger has no epoch timestamp, so
 *    period membership is by recorded_at — with the reward sync running
 *    continuously this tracks the epochs of the month closely, but a sync
 *    backlog can shift rows into the following month's digest.
 *  - Incidents/alerts: skynet.alerts rows triggered for the node during the
 *    period, counted by severity with the most severe titles listed.
 *
 * Scheduling & delivery:
 *  - runScheduledOperatorReports() is swept hourly by the
 *    OperatorReportScheduler background job. A subscription is due when the
 *    UTC day of month has reached day_of_month and no report row exists for
 *    the current monthly period yet.
 *  - Delivery is an email with the PDF attached (nodemailer, same SMTP env
 *    config as lib/notifications.ts). Failures mark the row 'failed' with
 *    attempts + last_error and are retried on later sweeps until
 *    MAX_DELIVERY_ATTEMPTS; exhaustion raises a deduped skynet.alerts row so
 *    a broken report pipeline is never silently dropped (acceptance #4).
 *
 * Degradation contract (matches lib/reward-ledger.ts): missing tables
 * (SQLSTATE 42P01) return null/[] to API callers (503 with persisted: false)
 * and make the scheduler sweep a logged no-op, never a crash.
 */

import nodemailer from 'nodemailer';
import { buildUnsubscribeUrl } from '@/lib/report-unsubscribe';
import { query, queryAll } from './db';
import { logger } from './logger';
import { buildTextPdf, paginateLines } from './pdf';
import {
  getXdcPriceQuote,
  normalizeAddress,
  rewardWeiToUsd,
  sumRewardWei,
  weiToXdcString,
} from './reward-ledger';
import { AVAILABILITY_BUCKET_SECONDS, periodBounds } from './sla';
import { occupiedBucketCount } from './db/queries/node-metrics-internal';

// ---------------------------------------------------------------------------
// Types & constants
// ---------------------------------------------------------------------------

export type OperatorReportSchedule = 'monthly';
export const OPERATOR_REPORT_SCHEDULES: readonly OperatorReportSchedule[] = ['monthly'];

export type OperatorReportStatus = 'generated' | 'sent' | 'failed';

export const MAX_EMAIL_LENGTH = 254;
export const MIN_DAY_OF_MONTH = 1;
/** 28 so the schedule exists in every month, February included. */
export const MAX_DAY_OF_MONTH = 28;

/** Delivery attempts before a failed report is paged as an alert. */
export const MAX_DELIVERY_ATTEMPTS = Math.max(
  1,
  parseInt(process.env.OPERATOR_REPORT_MAX_ATTEMPTS || '5', 10) || 5,
);

/** Alert titles listed per masternode section in the report. */
const MAX_ALERT_LINES = 5;

export interface OperatorReportSubscription {
  id: number;
  operatorId: number;
  operatorName: string | null;
  email: string;
  schedule: OperatorReportSchedule;
  dayOfMonth: number;
  slaTargetPercent: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ReportPeriod {
  start: Date;
  end: Date;
}

/** One masternode's section of the consolidated report. */
export interface MasternodeReportSection {
  nodeId: string;
  nodeName: string;
  /** 0x-prefixed lowercase coinbase, or null when the node never reported one. */
  coinbase: string | null;
  /** Availability over the period in 5-min buckets; null when no telemetry. */
  uptimePercent: number | null;
  slaTargetPercent: number;
  /** null when uptimePercent is null (no data to judge). */
  slaMet: boolean | null;
  rewardWei: string;
  rewardXdc: string;
  rewardUsd: string | null;
  epochCount: number;
  alertsTriggered: number;
  criticalAlerts: number;
  /** Up to MAX_ALERT_LINES titles, criticals first. */
  topAlerts: string[];
}

export interface OperatorReportData {
  operatorName: string;
  email: string;
  generatedAt: string;
  periodStart: string;
  periodEnd: string;
  slaTargetPercent: number;
  priceUsd: number | null;
  priceSource: string | null;
  sections: MasternodeReportSection[];
  totals: {
    masternodeCount: number;
    slaBreaches: number;
    rewardWei: string;
    rewardXdc: string;
    rewardUsd: string | null;
    epochCount: number;
    alertsTriggered: number;
    criticalAlerts: number;
  };
}

export interface StoredOperatorReport {
  id: number;
  subscriptionId: number;
  periodStart: string;
  periodEnd: string;
  status: OperatorReportStatus;
  summary: OperatorReportData;
  attempts: number;
  lastError: string | null;
  generatedAt: string;
  deliveredAt: string | null;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-testable)
// ---------------------------------------------------------------------------

/** Pragmatic email shape check (delivery itself is the real verification). */
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validate subscription input; returns an error string or null. */
export function validateSubscriptionInput(input: {
  operatorId?: unknown;
  email?: unknown;
  schedule?: unknown;
  dayOfMonth?: unknown;
  slaTargetPercent?: unknown;
}): string | null {
  if (input.operatorId !== undefined) {
    const id = Number(input.operatorId);
    if (!Number.isInteger(id) || id <= 0) return 'operatorId must be a positive integer';
  }
  if (input.email !== undefined) {
    if (typeof input.email !== 'string' ||
        input.email.length === 0 ||
        input.email.length > MAX_EMAIL_LENGTH ||
        !EMAIL_REGEX.test(input.email)) {
      return `email must be a valid address (1-${MAX_EMAIL_LENGTH} chars)`;
    }
  }
  if (input.schedule !== undefined &&
      !OPERATOR_REPORT_SCHEDULES.includes(input.schedule as OperatorReportSchedule)) {
    return `schedule must be one of: ${OPERATOR_REPORT_SCHEDULES.join(', ')}`;
  }
  if (input.dayOfMonth !== undefined) {
    const d = Number(input.dayOfMonth);
    if (!Number.isInteger(d) || d < MIN_DAY_OF_MONTH || d > MAX_DAY_OF_MONTH) {
      return `dayOfMonth must be an integer between ${MIN_DAY_OF_MONTH} and ${MAX_DAY_OF_MONTH}`;
    }
  }
  if (input.slaTargetPercent !== undefined) {
    const p = Number(input.slaTargetPercent);
    if (!Number.isFinite(p) || p <= 0 || p > 100) return 'slaTargetPercent must be in (0, 100]';
  }
  return null;
}

/** Reporting period for a monthly schedule: the previous calendar month (UTC). */
export function monthlyPeriodBounds(now: Date): ReportPeriod {
  return periodBounds('monthly', now);
}

/**
 * A subscription becomes due once the UTC day of month reaches day_of_month.
 * Whether the period's report already exists is a DB concern (unique key on
 * (subscription_id, period_start, period_end)), so this stays pure.
 */
export function isSubscriptionDue(
  sub: Pick<OperatorReportSubscription, 'dayOfMonth' | 'enabled'>,
  now: Date,
): boolean {
  return sub.enabled && now.getUTCDate() >= sub.dayOfMonth;
}

/**
 * Availability percentage over a window (2 decimals), measured in 5-minute
 * occupancy buckets — the same availability model as the SLA engine. Returns
 * null when the window has no buckets (degenerate period).
 */
export function computeUptimePercent(occupiedBuckets: number, totalBuckets: number): number | null {
  if (totalBuckets <= 0) return null;
  const bounded = Math.min(Math.max(occupiedBuckets, 0), totalBuckets);
  return Math.round((bounded / totalBuckets) * 10000) / 100;
}

/** YYYY-MM period label used in subjects and file names. */
export function periodLabel(periodStart: string): string {
  return periodStart.slice(0, 7);
}

/** Attachment file name for a report, e.g. skynet-operator-report-acme-ops-2026-06.pdf. */
export function reportFileName(data: Pick<OperatorReportData, 'operatorName' | 'periodStart'>): string {
  const slug = data.operatorName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'operator';
  return `skynet-operator-report-${slug}-${periodLabel(data.periodStart)}.pdf`;
}

function formatUptime(section: MasternodeReportSection): string {
  if (section.uptimePercent == null) return 'no data';
  return `${section.uptimePercent.toFixed(2)}%`;
}

function formatSlaVerdict(section: MasternodeReportSection): string {
  if (section.slaMet == null) return 'NO DATA';
  return section.slaMet ? 'MET' : 'MISSED';
}

/**
 * Lay the report out as fixed-width statement lines (Courier keeps columns
 * aligned). Shared by the PDF renderer and the tests.
 */
export function buildReportLines(data: OperatorReportData): string[] {
  const lines: string[] = [
    'XDC SkyNet - Monthly Operator Report',
    `Operator:  ${data.operatorName}`,
    `Period:    ${periodLabel(data.periodStart)} (${data.periodStart} to ${data.periodEnd})`,
    `Generated: ${data.generatedAt}`,
    `SLA target: uptime >= ${data.slaTargetPercent}% per masternode`,
    data.priceUsd != null
      ? `XDC/USD: ${data.priceUsd} (source: ${data.priceSource ?? 'unknown'})`
      : 'XDC/USD: unavailable - USD values omitted',
    '',
  ];

  if (data.sections.length === 0) {
    lines.push('No masternodes are attributed to this operator.', '');
  }

  for (const section of data.sections) {
    lines.push(
      `Masternode: ${section.nodeName}`,
      `  coinbase:  ${section.coinbase ?? '(none recorded)'}`,
      `  uptime:    ${formatUptime(section)}  (target ${section.slaTargetPercent}%)  SLA ${formatSlaVerdict(section)}`,
      `  rewards:   ${section.rewardXdc} XDC over ${section.epochCount} epochs` +
        (section.rewardUsd != null ? `  ($${section.rewardUsd})` : ''),
      `  alerts:    ${section.alertsTriggered} triggered (${section.criticalAlerts} critical)`,
    );
    for (const title of section.topAlerts) {
      lines.push(`    - ${title}`);
    }
    lines.push('');
  }

  if (data.sections.length > 1) {
    const t = data.totals;
    lines.push(
      'Fleet totals',
      `  masternodes: ${t.masternodeCount}  (${t.slaBreaches} below SLA target)`,
      `  rewards:     ${t.rewardXdc} XDC over ${t.epochCount} epochs` +
        (t.rewardUsd != null ? `  ($${t.rewardUsd})` : ''),
      `  alerts:      ${t.alertsTriggered} triggered (${t.criticalAlerts} critical)`,
      '',
    );
  }

  lines.push('Generated by SkyNet scheduled operator reports (#740).');
  return lines;
}

/** Render the report as a PDF statement (dependency-free, via lib/pdf.ts). */
export function buildOperatorReportPdf(data: OperatorReportData): Buffer {
  // ~66 lines per US-Letter page at 9pt/12 leading with 0.5in margins.
  return buildTextPdf(paginateLines(buildReportLines(data), 66));
}

export function buildReportEmailSubject(data: OperatorReportData): string {
  return `XDC SkyNet monthly operator report - ${data.operatorName} - ${periodLabel(data.periodStart)}`;
}

/** Plain-text body for the delivery email; the PDF carries the full detail. */
export function buildReportEmailText(data: OperatorReportData, unsubscribeUrl?: string | null): string {
  const t = data.totals;
  return [
    `Monthly operator report for ${data.operatorName} (${periodLabel(data.periodStart)}).`,
    '',
    `Masternodes: ${t.masternodeCount} (${t.slaBreaches} below the ${data.slaTargetPercent}% uptime SLA target)`,
    `Rewards: ${t.rewardXdc} XDC over ${t.epochCount} epochs` +
      (t.rewardUsd != null ? ` ($${t.rewardUsd})` : ''),
    `Alerts: ${t.alertsTriggered} triggered (${t.criticalAlerts} critical)`,
    '',
    'The full statement is attached as a PDF.',
    ...(unsubscribeUrl ? ['', `Stop receiving these reports: ${unsubscribeUrl}`] : []),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Row mapping & persistence guard
// ---------------------------------------------------------------------------

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
}

function mapSubscription(row: any): OperatorReportSubscription {
  return {
    id: Number(row.id),
    operatorId: Number(row.operator_id),
    operatorName: row.operator_name ?? null,
    email: row.email,
    schedule: row.schedule,
    dayOfMonth: Number(row.day_of_month),
    slaTargetPercent: Number(row.sla_target_percent),
    enabled: Boolean(row.enabled),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function mapReport(row: any): StoredOperatorReport {
  return {
    id: Number(row.id),
    subscriptionId: Number(row.subscription_id),
    periodStart: new Date(row.period_start).toISOString(),
    periodEnd: new Date(row.period_end).toISOString(),
    status: row.status,
    summary: row.summary,
    attempts: Number(row.attempts),
    lastError: row.last_error ?? null,
    generatedAt: new Date(row.generated_at).toISOString(),
    deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
  };
}

const SUBSCRIPTION_SELECT =
  `SELECT s.*, o.name AS operator_name
     FROM skynet.operator_report_subscriptions s
     JOIN skynet.operators o ON o.id = s.operator_id`;

// ---------------------------------------------------------------------------
// Subscription CRUD
// ---------------------------------------------------------------------------

/** All subscriptions (operator name joined), ordered by id. */
export async function listSubscriptions(): Promise<OperatorReportSubscription[] | null> {
  try {
    const rows = await queryAll<any>(`${SUBSCRIPTION_SELECT} ORDER BY s.id`);
    return rows.map(mapSubscription);
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

/** One subscription by id, or null when unknown / table missing. */
export async function getSubscription(id: number): Promise<OperatorReportSubscription | null> {
  try {
    const rows = await queryAll<any>(`${SUBSCRIPTION_SELECT} WHERE s.id = $1`, [id]);
    return rows.length ? mapSubscription(rows[0]) : null;
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

export interface CreateSubscriptionInput {
  operatorId: number;
  email: string;
  dayOfMonth?: number;
  slaTargetPercent?: number;
}

/** Create a subscription. Throws on unique violation ((operator, email) taken). */
export async function createSubscription(
  input: CreateSubscriptionInput,
): Promise<OperatorReportSubscription> {
  const result = await query(
    `INSERT INTO skynet.operator_report_subscriptions
       (operator_id, email, day_of_month, sla_target_percent)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [input.operatorId, input.email.trim(), input.dayOfMonth ?? 1, input.slaTargetPercent ?? 99.9],
  );
  const created = await getSubscription(Number(result.rows[0].id));
  if (!created) throw new Error('failed to load created subscription');
  return created;
}

export interface UpdateSubscriptionInput {
  email?: string;
  dayOfMonth?: number;
  slaTargetPercent?: number;
  enabled?: boolean;
}

/** Patch a subscription; returns the updated row, or null when id is unknown. */
export async function updateSubscription(
  id: number,
  patch: UpdateSubscriptionInput,
): Promise<OperatorReportSubscription | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const add = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };

  if (patch.email !== undefined) add('email', patch.email.trim());
  if (patch.dayOfMonth !== undefined) add('day_of_month', patch.dayOfMonth);
  if (patch.slaTargetPercent !== undefined) add('sla_target_percent', patch.slaTargetPercent);
  if (patch.enabled !== undefined) add('enabled', patch.enabled);

  if (sets.length === 0) return getSubscription(id);
  sets.push('updated_at = NOW()');

  params.push(id);
  const result = await query(
    `UPDATE skynet.operator_report_subscriptions SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id`,
    params,
  );
  if (result.rows.length === 0) return null;
  return getSubscription(id);
}

/** Delete a subscription (its reports cascade). Returns false when unknown. */
export async function deleteSubscription(id: number): Promise<boolean> {
  const result = await query(
    `DELETE FROM skynet.operator_report_subscriptions WHERE id = $1 RETURNING id`,
    [id],
  );
  return result.rows.length > 0;
}

// ---------------------------------------------------------------------------
// Data collection
// ---------------------------------------------------------------------------

interface OperatorNodeRow {
  id: string;
  name: string;
  coinbase: string | null;
}

/** Nodes attributed to the operator (manual attributions, migration 160). */
async function listOperatorNodes(operatorId: number): Promise<OperatorNodeRow[]> {
  const rows = await queryAll<OperatorNodeRow>(
    `SELECT n.id, n.name, n.coinbase
       FROM skynet.nodes n
       JOIN skynet.operator_attributions a ON a.node_key = lower(n.name)
      WHERE a.operator_id = $1
        AND n.is_active = true
      ORDER BY n.name`,
    [operatorId],
  );
  return rows;
}

/** Occupied 5-minute buckets for a node over the period (SLA availability model). */
async function occupiedBuckets(nodeId: string, period: ReportPeriod): Promise<number> {
  const result = await occupiedBucketCount(
    query,
    AVAILABILITY_BUCKET_SECONDS,
    nodeId,
    period.start.toISOString(),
    period.end.toISOString(),
  );
  return Number(result.rows[0]?.occupied ?? 0);
}

interface PeriodRewards {
  totalWei: string;
  epochCount: number;
}

/**
 * Rewards recorded for a coinbase during the period. A missing ledger
 * (migration 117 not applied) degrades to zeros, never an error.
 */
async function rewardsInPeriod(coinbase: string, period: ReportPeriod): Promise<PeriodRewards> {
  try {
    const result = await query(
      `SELECT COALESCE(SUM(reward_wei), 0)::text AS total_wei, COUNT(*) AS epoch_count
         FROM skynet.reward_ledger
        WHERE address = $1 AND recorded_at >= $2 AND recorded_at < $3`,
      [normalizeAddress(coinbase), period.start.toISOString(), period.end.toISOString()],
    );
    return {
      totalWei: result.rows[0]?.total_wei ?? '0',
      epochCount: Number(result.rows[0]?.epoch_count ?? 0),
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return { totalWei: '0', epochCount: 0 };
    throw error;
  }
}

interface PeriodAlerts {
  total: number;
  critical: number;
  topTitles: string[];
}

/** Alerts triggered for a node during the period (titles, criticals first). */
async function alertsInPeriod(nodeId: string, period: ReportPeriod): Promise<PeriodAlerts> {
  try {
    const rows = await queryAll<{ severity: string; title: string }>(
      `SELECT severity, title
         FROM skynet.alerts
        WHERE node_id = $1 AND triggered_at >= $2 AND triggered_at < $3
        ORDER BY triggered_at DESC
        LIMIT 200`,
      [nodeId, period.start.toISOString(), period.end.toISOString()],
    );
    const critical = rows.filter((r) => r.severity === 'critical').length;
    const titles: string[] = [];
    for (const row of [...rows].sort((a, b) => Number(b.severity === 'critical') - Number(a.severity === 'critical'))) {
      if (titles.length >= MAX_ALERT_LINES) break;
      if (!titles.includes(row.title)) titles.push(row.title);
    }
    return { total: rows.length, critical, topTitles: titles };
  } catch (error) {
    if (isUndefinedTableError(error)) return { total: 0, critical: 0, topTitles: [] };
    throw error;
  }
}

/**
 * Assemble the full report payload for a subscription over a period: one
 * section per attributed masternode plus fleet totals.
 */
export async function collectReportData(
  sub: OperatorReportSubscription,
  period: ReportPeriod,
  now: Date = new Date(),
): Promise<OperatorReportData> {
  const totalBuckets = Math.floor(
    Math.max(0, period.end.getTime() - period.start.getTime()) / 1000 / AVAILABILITY_BUCKET_SECONDS,
  );
  const price = await getXdcPriceQuote();

  const sections: MasternodeReportSection[] = [];
  for (const node of await listOperatorNodes(sub.operatorId)) {
    const occupied = await occupiedBuckets(node.id, period);
    const uptimePercent = computeUptimePercent(occupied, totalBuckets);
    const rewards = node.coinbase
      ? await rewardsInPeriod(node.coinbase, period)
      : { totalWei: '0', epochCount: 0 };
    const alerts = await alertsInPeriod(node.id, period);

    sections.push({
      nodeId: node.id,
      nodeName: node.name,
      coinbase: node.coinbase ? normalizeAddress(node.coinbase) : null,
      uptimePercent,
      slaTargetPercent: sub.slaTargetPercent,
      slaMet: uptimePercent == null ? null : uptimePercent >= sub.slaTargetPercent,
      rewardWei: rewards.totalWei,
      rewardXdc: weiToXdcString(rewards.totalWei),
      rewardUsd: rewardWeiToUsd(rewards.totalWei, price.priceUsd),
      epochCount: rewards.epochCount,
      alertsTriggered: alerts.total,
      criticalAlerts: alerts.critical,
      topAlerts: alerts.topTitles,
    });
  }

  const totalRewardWei = sumRewardWei(sections.map((s) => s.rewardWei));

  return {
    operatorName: sub.operatorName ?? `operator #${sub.operatorId}`,
    email: sub.email,
    generatedAt: now.toISOString(),
    periodStart: period.start.toISOString(),
    periodEnd: period.end.toISOString(),
    slaTargetPercent: sub.slaTargetPercent,
    priceUsd: price.priceUsd,
    priceSource: price.source,
    sections,
    totals: {
      masternodeCount: sections.length,
      slaBreaches: sections.filter((s) => s.slaMet === false).length,
      rewardWei: totalRewardWei,
      rewardXdc: weiToXdcString(totalRewardWei),
      rewardUsd: rewardWeiToUsd(totalRewardWei, price.priceUsd),
      epochCount: sections.reduce((acc, s) => acc + s.epochCount, 0),
      alertsTriggered: sections.reduce((acc, s) => acc + s.alertsTriggered, 0),
      criticalAlerts: sections.reduce((acc, s) => acc + s.criticalAlerts, 0),
    },
  };
}

// ---------------------------------------------------------------------------
// Generation (idempotent per subscription + period)
// ---------------------------------------------------------------------------

/** Existing report row for a subscription + period, or null. */
export async function findReport(
  subscriptionId: number,
  period: ReportPeriod,
): Promise<StoredOperatorReport | null> {
  const rows = await queryAll<any>(
    `SELECT id, subscription_id, period_start, period_end, status, summary,
            attempts, last_error, generated_at, delivered_at
       FROM skynet.operator_reports
      WHERE subscription_id = $1 AND period_start = $2 AND period_end = $3`,
    [subscriptionId, period.start.toISOString(), period.end.toISOString()],
  );
  return rows.length ? mapReport(rows[0]) : null;
}

/**
 * Generate the report for a subscription and period: collect data, render
 * the PDF, persist both. Idempotent — an existing row for the period is
 * returned unchanged (delivery retries re-send the stored artifact).
 */
export async function generateOperatorReport(
  sub: OperatorReportSubscription,
  period: ReportPeriod,
  now: Date = new Date(),
): Promise<StoredOperatorReport> {
  const existing = await findReport(sub.id, period);
  if (existing) return existing;

  const data = await collectReportData(sub, period, now);
  const pdf = buildOperatorReportPdf(data);

  const result = await query(
    `INSERT INTO skynet.operator_reports
       (subscription_id, period_start, period_end, status, summary, pdf)
     VALUES ($1, $2, $3, 'generated', $4, $5)
     ON CONFLICT ON CONSTRAINT operator_reports_unique DO NOTHING
     RETURNING id`,
    [sub.id, period.start.toISOString(), period.end.toISOString(), JSON.stringify(data), pdf],
  );

  // Lost the idempotency race — another worker generated it first.
  if (result.rows.length === 0) {
    const raced = await findReport(sub.id, period);
    if (raced) return raced;
    throw new Error('report insert raced and existing row could not be loaded');
  }

  const created = await findReport(sub.id, period);
  if (!created) throw new Error('failed to load generated report');
  return created;
}

/** Recent reports for a subscription, newest period first. */
export async function listReports(
  subscriptionId: number,
  limit = 20,
): Promise<StoredOperatorReport[]> {
  const capped = Math.min(Math.max(limit, 1), 100);
  const rows = await queryAll<any>(
    `SELECT id, subscription_id, period_start, period_end, status, summary,
            attempts, last_error, generated_at, delivered_at
       FROM skynet.operator_reports
      WHERE subscription_id = $1
      ORDER BY period_start DESC
      LIMIT $2`,
    [subscriptionId, capped],
  );
  return rows.map(mapReport);
}

// ---------------------------------------------------------------------------
// Delivery (email with PDF attachment, retried, alerted on exhaustion)
// ---------------------------------------------------------------------------

function failureFingerprint(subscriptionId: number, periodStart: string): string {
  return `operator-report-failed-${subscriptionId}-${periodStart}`;
}

/** Page a deduped alert when a report exhausts its delivery attempts. */
async function fireDeliveryFailureAlert(
  sub: OperatorReportSubscription,
  report: StoredOperatorReport,
): Promise<void> {
  await query(
    `INSERT INTO skynet.alerts
       (severity, title, message, status, fingerprint, triggered_at)
     VALUES ('warning', $1, $2, 'active', $3, NOW())
     ON CONFLICT (fingerprint) DO NOTHING`,
    [
      `Operator report delivery failed: ${sub.operatorName ?? sub.operatorId}`,
      `Monthly report for ${sub.email} (period ${periodLabel(report.periodStart)}) failed ` +
        `${report.attempts} delivery attempts. Last error: ${report.lastError ?? 'unknown'}. ` +
        `Fix SMTP configuration or the subscription, then re-run delivery.`,
      failureFingerprint(sub.id, report.periodStart),
    ],
  ).catch((err) => {
    logger.warn('[OperatorReports] Failed to raise delivery-failure alert', {
      subscriptionId: sub.id,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * Send one generated report by email (PDF attached) and record the outcome.
 * Never throws: failures persist status='failed', attempts+1 and last_error,
 * and once attempts reach MAX_DELIVERY_ATTEMPTS a deduped alert is raised.
 * Returns true when the report was delivered.
 */
export async function deliverOperatorReport(
  sub: OperatorReportSubscription,
  report: StoredOperatorReport,
): Promise<boolean> {
  const host = process.env.SMTP_HOST;
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || 'XDC SkyNet <reports@xdc.network>';

  let delivered = false;
  let lastError: string | null = null;

  try {
    if (!host || !user || !pass) {
      throw new Error('SMTP not configured (SMTP_HOST/SMTP_USER/SMTP_PASS required)');
    }
    const rows = await queryAll<{ pdf: Buffer }>(
      `SELECT pdf FROM skynet.operator_reports WHERE id = $1`,
      [report.id],
    );
    if (rows.length === 0) throw new Error(`report ${report.id} not found`);
    const pdf = rows[0]?.pdf;
    if (!pdf) throw new Error(`report ${report.id} has no PDF artifact`);

    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
    });
    // #1168: signed one-click unsubscribe link in the body and the
    // List-Unsubscribe header; absent when no secret/base URL is configured.
    const unsubscribeUrl = buildUnsubscribeUrl(sub.id);
    await transporter.sendMail({
      from,
      to: sub.email,
      subject: buildReportEmailSubject(report.summary),
      text: buildReportEmailText(report.summary, unsubscribeUrl),
      ...(unsubscribeUrl ? { headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>` } } : {}),
      attachments: [
        {
          filename: reportFileName(report.summary),
          content: pdf,
          contentType: 'application/pdf',
        },
      ],
    });
    delivered = true;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
  }

  const attempts = report.attempts + 1;
  await query(
    `UPDATE skynet.operator_reports
        SET status = $2,
            attempts = $3,
            last_error = $4,
            delivered_at = CASE WHEN $2 = 'sent' THEN NOW() ELSE delivered_at END
      WHERE id = $1`,
    [report.id, delivered ? 'sent' : 'failed', attempts, lastError],
  );

  if (!delivered) {
    logger.error('[OperatorReports] Report delivery failed', {
      subscriptionId: sub.id,
      reportId: report.id,
      attempts,
      error: lastError,
    });
    if (attempts >= MAX_DELIVERY_ATTEMPTS) {
      await fireDeliveryFailureAlert(sub, { ...report, attempts, lastError });
    }
  }
  return delivered;
}

// ---------------------------------------------------------------------------
// Scheduler entrypoint
// ---------------------------------------------------------------------------

export interface ScheduledRunResult {
  generated: number;
  sent: number;
  failed: number;
  retried: number;
}

/**
 * One scheduler sweep:
 *  1. For every due subscription (day_of_month reached, no report row for
 *     the current monthly period) generate the report and deliver it.
 *  2. Retry delivery for reports still 'generated'/'failed' below the
 *     attempt budget.
 * Per-subscription failures are logged and surfaced (failed row, alert on
 * exhaustion) — one bad subscription never blocks the rest, and nothing is
 * silently dropped. A missing migration 167 makes the sweep a logged no-op.
 */
export async function runScheduledOperatorReports(now: Date = new Date()): Promise<ScheduledRunResult> {
  const result: ScheduledRunResult = { generated: 0, sent: 0, failed: 0, retried: 0 };

  let subscriptions: OperatorReportSubscription[] | null;
  try {
    subscriptions = await listSubscriptions();
  } catch (error) {
    logger.error('[OperatorReports] Failed to list subscriptions', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error; // let the job monitor record the failure (#375)
  }
  if (subscriptions == null) {
    logger.warn('[OperatorReports] Migration 167 not applied yet — skipping sweep');
    return result;
  }

  const period = monthlyPeriodBounds(now);

  for (const sub of subscriptions) {
    if (!isSubscriptionDue(sub, now)) continue;
    try {
      const existing = await findReport(sub.id, period);
      if (existing) continue; // already generated; the retry pass below handles delivery
      const report = await generateOperatorReport(sub, period, now);
      result.generated++;
      if (await deliverOperatorReport(sub, report)) result.sent++;
      else result.failed++;
    } catch (error) {
      result.failed++;
      logger.error('[OperatorReports] Scheduled generation failed', {
        subscriptionId: sub.id,
        operatorId: sub.operatorId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Retry pass: undelivered reports with budget left, regardless of age.
  let pending: StoredOperatorReport[] = [];
  try {
    const rows = await queryAll<any>(
      `SELECT id, subscription_id, period_start, period_end, status, summary,
              attempts, last_error, generated_at, delivered_at
         FROM skynet.operator_reports
        WHERE status IN ('generated', 'failed') AND attempts < $1
        ORDER BY period_start ASC
        LIMIT 100`,
      [MAX_DELIVERY_ATTEMPTS],
    );
    pending = rows.map(mapReport);
  } catch (error) {
    logger.error('[OperatorReports] Failed to list pending deliveries', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  for (const report of pending) {
    const sub = await getSubscription(report.subscriptionId);
    if (!sub || !sub.enabled) continue;
    result.retried++;
    if (await deliverOperatorReport(sub, report)) result.sent++;
    else result.failed++;
  }

  return result;
}

/**
 * Manual trigger (API): generate the current monthly period's report for a
 * subscription when absent, then (re-)deliver unless already sent. Returns
 * the report row, or null when the subscription is unknown.
 */
export async function generateAndDeliverNow(
  subscriptionId: number,
  now: Date = new Date(),
): Promise<{ report: StoredOperatorReport; delivered: boolean } | null> {
  const sub = await getSubscription(subscriptionId);
  if (!sub) return null;

  const period = monthlyPeriodBounds(now);
  const report = await generateOperatorReport(sub, period, now);
  if (report.status === 'sent') return { report, delivered: true };

  const delivered = await deliverOperatorReport(sub, report);
  const refreshed = await findReport(sub.id, period);
  return { report: refreshed ?? report, delivered };
}

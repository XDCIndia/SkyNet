/**
 * Live stakeholder summaries during incidents (#748).
 *
 * Extends the incident workflow (#645, lib/incident-workflow.ts) with
 * stakeholder communication drafts:
 *
 *   1. Auto-draft — every incident state change (declared → mitigating →
 *      resolved, and the initial declaration) triggers tryAutoDraftSummary(),
 *      which renders a draft from the incident row + its timeline. Drafts are
 *      deterministic template renders, not free-form LLM output, so they are
 *      safe to generate unattended.
 *   2. Tone templates — 'public' (plain language for the status page),
 *      'technical' (full detail for operators), 'executive' (impact-first,
 *      milestones only).
 *   3. Edit-before-publish — drafts are mutable while status = 'draft'
 *      (updateSummaryDraft sets the `edited` flag); publishing locks them.
 *   4. One-click publish — publishSummary() pushes the draft to the public
 *      status page (skynet.status_page_updates, rendered by app/status/page.tsx)
 *      and/or Telegram (lib/telegram.ts), recording per-channel outcomes.
 *
 * The pure helpers (tone templates, draft renderer, telegram formatter) are
 * DB-free so they can be unit-tested; the DB functions use the resilient
 * client like lib/status-page.ts. Auto-drafting is best-effort: failures are
 * logged and swallowed so summary generation can never break incident ingest
 * or lifecycle transitions.
 */

import { query } from './db';
import { logger } from './logger';
import { getDefaultTelegramBot } from './telegram';
import {
  getIncidentTimeline,
  recordTimelineEvent,
  type IncidentRow,
  type IncidentTimelineEvent,
} from './incident-workflow';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const SUMMARY_TONES = ['public', 'technical', 'executive'] as const;
export type SummaryTone = (typeof SUMMARY_TONES)[number];

export const SUMMARY_STATUSES = ['draft', 'published'] as const;
export type SummaryStatus = (typeof SUMMARY_STATUSES)[number];

export const PUBLISH_CHANNELS = ['status_page', 'telegram'] as const;
export type PublishChannel = (typeof PUBLISH_CHANNELS)[number];

/** Per-channel delivery outcome recorded in published_channels. */
export type ChannelOutcome = 'published' | 'sent' | 'skipped' | 'failed';

export interface IncidentSummaryRow {
  id: number;
  incident_id: number;
  tone: SummaryTone;
  status: SummaryStatus;
  content: string;
  edited: boolean;
  generated_by: 'auto' | 'manual';
  published_channels: Record<string, ChannelOutcome>;
  created_by: string;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface StatusPageUpdateRow {
  id: number;
  incident_id: number | null;
  summary_id: number | null;
  title: string;
  body: string;
  published_by: string;
  published_at: string;
}

export function isSummaryTone(value: string): value is SummaryTone {
  return (SUMMARY_TONES as readonly string[]).includes(value);
}

export function isPublishChannel(value: string): value is PublishChannel {
  return (PUBLISH_CHANNELS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Tone templates (pure)
// ---------------------------------------------------------------------------

export interface ToneTemplate {
  tone: SummaryTone;
  /** Human label for UI pickers. */
  label: string;
  /** What this tone is for — shown in the UI next to the picker. */
  description: string;
  /** Include the full event-by-event timeline (technical audiences). */
  includeFullTimeline: boolean;
  /** Include internal identifiers (node id, incident type, occurrence count). */
  includeInternals: boolean;
}

export const TONE_TEMPLATES: Record<SummaryTone, ToneTemplate> = {
  public: {
    tone: 'public',
    label: 'Public',
    description: 'Plain-language update for the public status page — no jargon, no internal IDs.',
    includeFullTimeline: false,
    includeInternals: false,
  },
  technical: {
    tone: 'technical',
    label: 'Technical',
    description: 'Full operator detail — node IDs, severity, occurrence counts, event timeline.',
    includeFullTimeline: true,
    includeInternals: true,
  },
  executive: {
    tone: 'executive',
    label: 'Executive',
    description: 'Impact-first brief — current state and key milestones only.',
    includeFullTimeline: false,
    includeInternals: false,
  },
};

// ---------------------------------------------------------------------------
// Draft renderer (pure)
// ---------------------------------------------------------------------------

const LIFECYCLE_LABEL: Record<string, string> = {
  declared: 'investigating',
  mitigating: 'mitigating',
  resolved: 'resolved',
};

/** Short public title for a summary / status-page update. */
export function summaryTitle(incident: Pick<IncidentRow, 'id' | 'title' | 'message'>): string {
  const base = incident.title ?? incident.message ?? `Incident #${incident.id}`;
  return base.length > 120 ? `${base.slice(0, 117)}…` : base;
}

function fmt(ts: string | null | undefined): string {
  return ts ? new Date(ts).toISOString() : '—';
}

/** Milestone events only (declaration + lifecycle transitions), oldest first. */
function milestoneEvents(events: IncidentTimelineEvent[]): IncidentTimelineEvent[] {
  return events.filter((e) => e.event_type === 'declared' || e.event_type === 'lifecycle');
}

/**
 * Render a stakeholder-summary draft from the incident row and its timeline.
 * Deterministic: same incident + timeline + tone → same text, so auto-drafts
 * are auditable and the operator always edits a predictable starting point.
 */
export function buildSummaryDraft(
  incident: IncidentRow,
  events: IncidentTimelineEvent[],
  tone: SummaryTone,
): string {
  const template = TONE_TEMPLATES[tone];
  const state = LIFECYCLE_LABEL[incident.lifecycle] ?? incident.lifecycle;
  const nodeLabel = incident.node_name ?? incident.node_id ?? 'affected node';

  const lines: string[] = [];

  if (tone === 'executive') {
    lines.push(
      `Status: ${state.toUpperCase()} — ${summaryTitle(incident)}`,
      '',
      `Impact: ${incident.severity} severity incident affecting ${nodeLabel}.`,
      `Current state: ${state}.`,
    );
  } else if (tone === 'technical') {
    lines.push(
      `[${state.toUpperCase()}] ${summaryTitle(incident)}`,
      '',
      `- Incident: #${incident.id} (${incident.type})`,
      `- Node: ${nodeLabel}${incident.node_id ? ` (${incident.node_id})` : ''}`,
      `- Severity: ${incident.severity}`,
      `- Lifecycle: ${incident.lifecycle} (declared ${fmt(incident.declared_at ?? incident.first_seen ?? incident.detected_at)}` +
        `${incident.mitigating_at ? `, mitigating ${fmt(incident.mitigating_at)}` : ''}` +
        `${incident.resolved_at ? `, resolved ${fmt(incident.resolved_at)}` : ''})`,
      `- Occurrences: ${incident.occurrence_count}`,
    );
  } else {
    // public — plain language, no internal identifiers
    lines.push(
      `Update: ${summaryTitle(incident)}`,
      '',
      incident.lifecycle === 'resolved'
        ? `The issue affecting ${nodeLabel} has been resolved.`
        : `We are currently ${state} an issue affecting ${nodeLabel}.`,
    );
    if (incident.message && incident.message !== incident.title) {
      lines.push(`Details: ${incident.message}`);
    }
  }

  const milestones = milestoneEvents(events);
  if (template.includeFullTimeline) {
    lines.push('', 'Timeline:');
    if (events.length === 0) {
      lines.push('- (no timeline events captured yet)');
    } else {
      for (const e of events) {
        lines.push(`- ${fmt(e.occurred_at)} — [${e.event_type}] ${e.message}`);
      }
    }
  } else if (milestones.length > 0) {
    lines.push('', 'Key updates:');
    for (const e of milestones) {
      lines.push(`- ${fmt(e.occurred_at)} — ${e.message}`);
    }
  }

  lines.push(
    '',
    incident.lifecycle === 'resolved'
      ? 'A postmortem will follow.'
      : 'Next update as the situation evolves.',
  );

  return lines.join('\n');
}

/** Telegram HTML rendering of a summary ( Telegram limit: 4096 chars ). */
export function formatSummaryForTelegram(
  summary: Pick<IncidentSummaryRow, 'content'>,
  incident: Pick<IncidentRow, 'id' | 'severity' | 'lifecycle'>,
): string {
  const emoji = incident.severity === 'critical' ? '🔴' : incident.severity === 'warning' ? '🟡' : '🔵';
  const state = (LIFECYCLE_LABEL[incident.lifecycle] ?? incident.lifecycle).toUpperCase();
  // Escape HTML in the draft body before embedding in the HTML parse mode.
  const body = summary.content
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const header = `${emoji} <b>Incident #${incident.id} — ${state}</b>\n\n`;
  const max = 4096 - header.length - 1;
  return header + (body.length > max ? `${body.slice(0, max - 1)}…` : body);
}

// ---------------------------------------------------------------------------
// DB-backed operations
// ---------------------------------------------------------------------------

async function getIncidentById(incidentId: number): Promise<IncidentRow | null> {
  const result = await query<IncidentRow>(
    `SELECT i.*, n.name AS node_name
       FROM skynet.incidents i
       LEFT JOIN skynet.nodes n ON i.node_id = n.id
      WHERE i.id = $1`,
    [incidentId],
  );
  return result.rows[0] ?? null;
}

/** List summaries for an incident, newest first. */
export async function listIncidentSummaries(incidentId: number): Promise<IncidentSummaryRow[]> {
  const result = await query<IncidentSummaryRow>(
    `SELECT id, incident_id, tone, status, content, edited, generated_by,
            published_channels, created_by, published_at, created_at, updated_at
       FROM skynet.incident_summaries
      WHERE incident_id = $1
      ORDER BY created_at DESC, id DESC`,
    [incidentId],
  );
  return result.rows;
}

export async function getSummaryById(
  incidentId: number,
  summaryId: number,
): Promise<IncidentSummaryRow | null> {
  const result = await query<IncidentSummaryRow>(
    `SELECT id, incident_id, tone, status, content, edited, generated_by,
            published_channels, created_by, published_at, created_at, updated_at
       FROM skynet.incident_summaries
      WHERE id = $1 AND incident_id = $2`,
    [summaryId, incidentId],
  );
  return result.rows[0] ?? null;
}

/**
 * Generate a draft from the incident row + timeline. `generatedBy` is 'auto'
 * when triggered by a state change, 'manual' when requested via the API.
 */
export async function createSummaryDraft(
  incidentId: number,
  opts: { tone?: SummaryTone; actor?: string; generatedBy?: 'auto' | 'manual' } = {},
): Promise<IncidentSummaryRow> {
  const incident = await getIncidentById(incidentId);
  if (!incident) throw new Error(`incident ${incidentId} not found`);

  const tone = opts.tone ?? 'public';
  const timeline = await getIncidentTimeline(incidentId);
  const content = buildSummaryDraft(incident, timeline, tone);
  const actor = opts.actor ?? 'system';
  const generatedBy = opts.generatedBy ?? 'manual';

  const result = await query<IncidentSummaryRow>(
    `INSERT INTO skynet.incident_summaries
       (incident_id, tone, content, generated_by, created_by)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [incidentId, tone, content, generatedBy, actor],
  );
  const row = result.rows[0];
  if (!row) throw new Error('failed to create summary draft');

  await recordTimelineEvent(incidentId, 'summary',
    `Stakeholder summary drafted (${tone} tone, ${generatedBy})`,
    { actor, metadata: { summary_id: row.id, tone, generated_by: generatedBy } },
  );

  return row;
}

/**
 * Edit-before-publish: replace the draft body. Drafts only — a published
 * summary is the public record and is immutable (publish a new one instead).
 */
export async function updateSummaryDraft(
  incidentId: number,
  summaryId: number,
  content: string,
  actor = 'operator',
): Promise<IncidentSummaryRow> {
  const existing = await getSummaryById(incidentId, summaryId);
  if (!existing) throw new Error(`summary ${summaryId} not found`);
  if (existing.status !== 'draft') {
    throw new Error(`summary ${summaryId} is already published and cannot be edited`);
  }

  const result = await query<IncidentSummaryRow>(
    `UPDATE skynet.incident_summaries
        SET content = $3, edited = TRUE, updated_at = NOW()
      WHERE id = $1 AND incident_id = $2
      RETURNING *`,
    [summaryId, incidentId, content],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`summary ${summaryId} not found`);

  await recordTimelineEvent(incidentId, 'summary',
    `Stakeholder summary edited before publish`,
    { actor, metadata: { summary_id: summaryId } },
  );

  return row;
}

export interface PublishResult {
  summary: IncidentSummaryRow;
  outcomes: Record<string, ChannelOutcome>;
}

/**
 * One-click publish: push the (possibly edited) draft to the requested
 * channels — the public status page (skynet.status_page_updates) and/or
 * Telegram. Per-channel outcomes are recorded on the row; a failed channel
 * does not roll back the others.
 */
export async function publishSummary(
  incidentId: number,
  summaryId: number,
  channels: PublishChannel[],
  actor = 'operator',
): Promise<PublishResult> {
  const summary = await getSummaryById(incidentId, summaryId);
  if (!summary) throw new Error(`summary ${summaryId} not found`);

  const incident = await getIncidentById(incidentId);
  if (!incident) throw new Error(`incident ${incidentId} not found`);

  const outcomes: Record<string, ChannelOutcome> = {};

  if (channels.includes('status_page')) {
    try {
      await query(
        `INSERT INTO skynet.status_page_updates
           (incident_id, summary_id, title, body, published_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [incidentId, summaryId, summaryTitle(incident), summary.content, actor],
      );
      outcomes.status_page = 'published';
    } catch (err) {
      logger.error('Summary publish to status page failed', {
        incidentId,
        summaryId,
        error: String(err),
      });
      outcomes.status_page = 'failed';
    }
  }

  if (channels.includes('telegram')) {
    const bot = getDefaultTelegramBot();
    if (!bot.isConfigured()) {
      outcomes.telegram = 'skipped';
    } else {
      const ok = await bot.sendMessage(formatSummaryForTelegram(summary, incident));
      outcomes.telegram = ok ? 'sent' : 'failed';
    }
  }

  const result = await query<IncidentSummaryRow>(
    `UPDATE skynet.incident_summaries
        SET status = 'published',
            published_channels = $3,
            published_at = NOW(),
            updated_at = NOW()
      WHERE id = $1 AND incident_id = $2
      RETURNING *`,
    [summaryId, incidentId, JSON.stringify(outcomes)],
  );
  const updated = result.rows[0];
  if (!updated) throw new Error(`summary ${summaryId} not found`);

  await recordTimelineEvent(incidentId, 'summary',
    `Stakeholder summary published (${channels.join(' + ')})`,
    { actor, metadata: { summary_id: summaryId, channels, outcomes } },
  );

  return { summary: updated, outcomes };
}

/**
 * Auto-draft trigger for incident state changes (#748). Best-effort: any
 * failure (migration 169 not applied, DB hiccup) is logged and swallowed so
 * summary generation can never break incident ingest or lifecycle transitions.
 */
export async function tryAutoDraftSummary(incidentId: number, trigger: string): Promise<void> {
  try {
    await createSummaryDraft(incidentId, {
      tone: 'public',
      actor: 'summary-drafter',
      generatedBy: 'auto',
    });
  } catch (err) {
    logger.warn('Auto stakeholder summary draft failed (non-fatal)', {
      incidentId,
      trigger,
      error: String(err),
    });
  }
}

/**
 * Recent published status-page updates, newest first — rendered on the
 * public /status page. Degrades to [] when migration 169 is not applied yet:
 * a missing table must never break the public status page.
 */
export async function getRecentStatusPageUpdates(limit = 5): Promise<StatusPageUpdateRow[]> {
  try {
    const result = await query<StatusPageUpdateRow>(
      `SELECT id, incident_id, summary_id, title, body, published_by, published_at
         FROM skynet.status_page_updates
        ORDER BY published_at DESC, id DESC
        LIMIT $1`,
      [limit],
    );
    return result.rows;
  } catch (err) {
    if (!String(err).includes('does not exist')) {
      logger.warn('Status page: incident updates query failed', { error: String(err) });
    }
    return [];
  }
}

/**
 * Incident workflow — roles, lifecycle, auto timeline, postmortems (#645).
 *
 * Extends the raw incident store (skynet.incidents) with an incident-command
 * layer:
 *
 *   1. Roles — a human `commander` owns the response, a `comms_lead` owns
 *      stakeholder communication. Stored as columns on skynet.incidents.
 *   2. Lifecycle — a forward-only state machine
 *      declared → mitigating → resolved, enforced by canTransitionLifecycle()
 *      and persisted via transitionLifecycle() (which also stamps
 *      declared_at / mitigating_at / resolved_at).
 *   3. Timeline — skynet.incident_timeline, an append-only event log.
 *      Events are auto-captured from skynet.alerts (captureRelatedAlerts,
 *      idempotent per alert) and node state (captureNodeState), plus the
 *      workflow's own transitions, role assignments, and operator notes.
 *   4. Postmortem — buildPostmortemDraft() renders a markdown draft from the
 *      incident row + timeline; stored on incidents.postmortem_draft when the
 *      lifecycle reaches 'resolved'.
 *   5. Status-page prompting — shouldPromptStatusPage() flags critical open
 *      incidents so the API/UI can nudge the comms lead to update the public
 *      status page (#641); markStatusPagePrompted() records the nudge.
 *
 * The pure helpers (transition rules, prompt rule, postmortem renderer) are
 * DB-free so they can be unit-tested; the DB functions use the resilient
 * client like lib/status-page.ts.
 */

import { query } from './db';
import { logger } from './logger';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const INCIDENT_LIFECYCLE_STATES = ['declared', 'mitigating', 'resolved'] as const;
export type IncidentLifecycle = (typeof INCIDENT_LIFECYCLE_STATES)[number];

export const TIMELINE_EVENT_TYPES = [
  'declared',
  'lifecycle',
  'role',
  'alert',
  'node_state',
  'note',
  'status_page_prompt',
  'postmortem',
  'summary',
] as const;
export type TimelineEventType = (typeof TIMELINE_EVENT_TYPES)[number];

/** Incident row shape the workflow reads/writes (superset of the base table). */
export interface IncidentRow {
  id: number;
  node_id: string | null;
  type: string;
  severity: 'critical' | 'warning' | 'info';
  title: string | null;
  message: string | null;
  status: string;
  lifecycle: IncidentLifecycle;
  commander: string | null;
  comms_lead: string | null;
  first_seen: string | null;
  last_seen: string | null;
  detected_at: string | null;
  declared_at: string | null;
  mitigating_at: string | null;
  resolved_at: string | null;
  occurrence_count: number;
  heal_action: string | null;
  heal_success: boolean | null;
  heal_attempts: number;
  postmortem_draft: string | null;
  status_page_prompted: boolean;
  node_name?: string | null;
}

export interface IncidentTimelineEvent {
  id: number;
  incident_id: number;
  event_type: TimelineEventType;
  message: string;
  actor: string;
  metadata: Record<string, unknown>;
  occurred_at: string;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested without a DB)
// ---------------------------------------------------------------------------

const LIFECYCLE_ORDER: Record<IncidentLifecycle, number> = {
  declared: 0,
  mitigating: 1,
  resolved: 2,
};

export function isIncidentLifecycle(value: string): value is IncidentLifecycle {
  return (INCIDENT_LIFECYCLE_STATES as readonly string[]).includes(value);
}

/**
 * Forward-only transitions, no self-loops:
 *   declared → mitigating, declared → resolved, mitigating → resolved.
 * Once resolved an incident stays resolved (re-detection opens a new incident
 * via fingerprint dedup with a fresh first_seen instead).
 */
export function canTransitionLifecycle(from: IncidentLifecycle, to: IncidentLifecycle): boolean {
  return LIFECYCLE_ORDER[to] > LIFECYCLE_ORDER[from];
}

/**
 * A critical, still-open incident that hasn't been prompted yet should nudge
 * the comms lead to publish an update on the public status page (#641).
 */
export function shouldPromptStatusPage(incident: {
  severity: string;
  lifecycle: IncidentLifecycle;
  status_page_prompted: boolean;
}): boolean {
  return (
    incident.severity === 'critical' &&
    incident.lifecycle !== 'resolved' &&
    !incident.status_page_prompted
  );
}

/**
 * Render a markdown postmortem draft from the incident row and its timeline.
 * Auto-generated when the lifecycle reaches 'resolved' — a draft for the
 * commander to edit, not a finished report.
 */
export function buildPostmortemDraft(
  incident: IncidentRow,
  events: IncidentTimelineEvent[],
): string {
  const fmt = (ts: string | null | undefined): string =>
    ts ? new Date(ts).toISOString() : '—';

  const lifecycleBits = [
    `declared ${fmt(incident.declared_at ?? incident.first_seen ?? incident.detected_at)}`,
    incident.mitigating_at ? `mitigating ${fmt(incident.mitigating_at)}` : null,
    `resolved ${fmt(incident.resolved_at)}`,
  ].filter(Boolean);

  const lines: string[] = [
    `# Postmortem (draft): ${incident.title ?? incident.message ?? `incident #${incident.id}`}`,
    '',
    `- **Incident**: #${incident.id} (${incident.type})`,
    `- **Node**: ${incident.node_name ?? incident.node_id ?? '—'}`,
    `- **Severity**: ${incident.severity}`,
    `- **Lifecycle**: ${lifecycleBits.join(' → ')}`,
    `- **Commander**: ${incident.commander ?? '—'}`,
    `- **Comms lead**: ${incident.comms_lead ?? '—'}`,
    `- **Occurrences**: ${incident.occurrence_count} (heal attempts: ${incident.heal_attempts}, action: ${incident.heal_action ?? 'none'}, success: ${incident.heal_success ? 'yes' : 'no'})`,
    '',
    '## Summary',
    '',
    incident.message ?? incident.title ?? '—',
    '',
    '## Timeline',
    '',
  ];

  if (events.length === 0) {
    lines.push('- (no timeline events captured)');
  } else {
    for (const e of events) {
      lines.push(`- ${fmt(e.occurred_at)} — [${e.event_type}] ${e.message} (${e.actor})`);
    }
  }

  lines.push(
    '',
    '## What went well',
    '',
    '- [ ] TODO',
    '',
    '## What went wrong',
    '',
    '- [ ] TODO',
    '',
    '## Action items',
    '',
    '- [ ] TODO',
    '',
  );

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// DB-backed workflow operations
// ---------------------------------------------------------------------------

/** Append an event to an incident's timeline. */
export async function recordTimelineEvent(
  incidentId: number,
  eventType: TimelineEventType,
  message: string,
  opts: { actor?: string; metadata?: Record<string, unknown> } = {},
): Promise<void> {
  await query(
    `INSERT INTO skynet.incident_timeline (incident_id, event_type, message, actor, metadata)
     VALUES ($1, $2, $3, $4, $5)`,
    [incidentId, eventType, message, opts.actor ?? 'system', JSON.stringify(opts.metadata ?? {})],
  );
}

/** Fetch the full timeline for an incident, oldest first. */
export async function getIncidentTimeline(incidentId: number): Promise<IncidentTimelineEvent[]> {
  const result = await query<IncidentTimelineEvent>(
    `SELECT id, incident_id, event_type, message, actor, metadata, occurred_at
       FROM skynet.incident_timeline
      WHERE incident_id = $1
      ORDER BY occurred_at ASC, id ASC`,
    [incidentId],
  );
  return result.rows;
}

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

/**
 * Auto-capture alerts related to this incident into the timeline. Matches
 * alerts for the same node inside the incident window (first_seen minus a
 * 5-minute grace period through resolution/now). Idempotent per alert via the
 * idx_incident_timeline_alert_dedup unique index + ON CONFLICT DO NOTHING.
 * Returns the number of newly captured events.
 */
export async function captureRelatedAlerts(incidentId: number): Promise<number> {
  const incident = await getIncidentById(incidentId);
  if (!incident || !incident.node_id) return 0;

  const result = await query(
    `INSERT INTO skynet.incident_timeline (incident_id, event_type, message, actor, metadata, occurred_at)
     SELECT $1,
            'alert',
            a.title || COALESCE(' — ' || a.message, ''),
            'alert-engine',
            jsonb_build_object('alert_id', a.id, 'severity', a.severity, 'status', a.status),
            a.triggered_at
       FROM skynet.alerts a
      WHERE a.node_id = $2
        AND a.triggered_at >= COALESCE($3::timestamptz, NOW()) - INTERVAL '5 minutes'
        AND a.triggered_at <= COALESCE($4::timestamptz, NOW())
      ON CONFLICT (incident_id, (metadata->>'alert_id')) WHERE metadata ? 'alert_id'
      DO NOTHING`,
    [incidentId, incident.node_id, incident.first_seen ?? incident.detected_at, incident.resolved_at],
  );
  return result.rowCount ?? 0;
}

/**
 * Snapshot the node's current state into the timeline. Called when the
 * incident is declared so the postmortem has the node context at detection
 * time (status, stall flag, block height, heartbeat age).
 */
export async function captureNodeState(incidentId: number): Promise<void> {
  const incident = await getIncidentById(incidentId);
  if (!incident || !incident.node_id) return;

  const result = await query<{
    name: string | null;
    status: string | null;
    stalled: boolean | null;
    block_height: string | null;
    last_heartbeat: string | null;
    peer_count: number | null;
  }>(
    `SELECT name, status, stalled, block_height::text, last_heartbeat::text, peer_count
       FROM skynet.nodes WHERE id = $1`,
    [incident.node_id],
  );
  const node = result.rows[0];
  if (!node) return;

  await recordTimelineEvent(incidentId, 'node_state',
    `Node ${node.name ?? incident.node_id} state at declaration: status=${node.status ?? 'unknown'}` +
    `${node.stalled ? ', stalled' : ''}` +
    `${node.block_height != null ? `, block ${node.block_height}` : ''}` +
    `${node.peer_count != null ? `, ${node.peer_count} peers` : ''}`,
    {
      actor: 'node-state',
      metadata: {
        node_status: node.status,
        stalled: node.stalled,
        block_height: node.block_height,
        last_heartbeat: node.last_heartbeat,
        peer_count: node.peer_count,
      },
    },
  );
}

/**
 * Move an incident along the declared → mitigating → resolved lifecycle.
 * Forward-only (canTransitionLifecycle); reaching 'resolved' also stamps
 * resolved_at, flips status to 'resolved', captures any late alerts, and
 * auto-drafts the postmortem from the timeline. Returns the updated row.
 */
export async function transitionLifecycle(
  incidentId: number,
  target: IncidentLifecycle,
  actor = 'system',
): Promise<IncidentRow> {
  const incident = await getIncidentById(incidentId);
  if (!incident) throw new Error(`incident ${incidentId} not found`);

  if (incident.lifecycle === target) {
    return incident; // idempotent no-op
  }
  if (!canTransitionLifecycle(incident.lifecycle, target)) {
    throw new Error(
      `invalid lifecycle transition: ${incident.lifecycle} → ${target} (forward-only: declared → mitigating → resolved)`,
    );
  }

  const resolved = target === 'resolved';
  const result = await query<IncidentRow>(
    `UPDATE skynet.incidents
        SET lifecycle = $2,
            mitigating_at = CASE WHEN $2 = 'mitigating' THEN NOW() ELSE mitigating_at END,
            resolved_at   = CASE WHEN $2 = 'resolved'   THEN NOW() ELSE resolved_at END,
            status        = CASE WHEN $2 = 'resolved'   THEN 'resolved' ELSE status END,
            declared_at   = COALESCE(declared_at, first_seen, detected_at, NOW())
      WHERE id = $1
      RETURNING *`,
    [incidentId, target],
  );
  const updated = result.rows[0];
  if (!updated) throw new Error(`incident ${incidentId} not found`);

  await recordTimelineEvent(incidentId, 'lifecycle',
    `Lifecycle ${incident.lifecycle} → ${target}`,
    { actor, metadata: { from: incident.lifecycle, to: target } },
  );

  if (resolved) {
    await captureRelatedAlerts(incidentId);
    const timeline = await getIncidentTimeline(incidentId);
    const draft = buildPostmortemDraft({ ...updated, node_name: incident.node_name }, timeline);
    await query(
      `UPDATE skynet.incidents SET postmortem_draft = $2 WHERE id = $1`,
      [incidentId, draft],
    );
    await recordTimelineEvent(incidentId, 'postmortem',
      'Postmortem draft auto-generated',
      { actor: 'postmortem-drafter' },
    );
    updated.postmortem_draft = draft;

    // #752: distill the resolved incident into the operational-memory
    // knowledge base so AI agents can query it during future incidents.
    // Best-effort (dynamic import like #748): a missing table/module must
    // never break the lifecycle transition itself.
    try {
      const { tryRecordResolution } = await import('./incident-knowledge-base');
      await tryRecordResolution(incidentId);
    } catch (err) {
      logger.warn('Knowledge-base capture failed (non-fatal)', {
        incidentId,
        error: String(err),
      });
    }
  }

  // #748: every state change re-drafts the stakeholder summary from the
  // timeline. Runs after the resolve-time captures above so the 'resolved'
  // draft includes late alerts and the postmortem event. Dynamic import
  // avoids a runtime cycle with lib/incident-summaries.ts; failures (incl.
  // a missing module) must never break the lifecycle transition itself.
  try {
    const { tryAutoDraftSummary } = await import('./incident-summaries');
    await tryAutoDraftSummary(incidentId, `lifecycle:${target}`);
  } catch (err) {
    logger.warn('Auto stakeholder summary draft failed (non-fatal)', {
      incidentId,
      error: String(err),
    });
  }

  return updated;
}

/** Assign (or clear) the incident commander / comms lead. */
export async function assignIncidentRoles(
  incidentId: number,
  roles: { commander?: string | null; commsLead?: string | null },
  actor = 'system',
): Promise<IncidentRow> {
  const incident = await getIncidentById(incidentId);
  if (!incident) throw new Error(`incident ${incidentId} not found`);

  const commander = roles.commander !== undefined ? roles.commander : incident.commander;
  const commsLead = roles.commsLead !== undefined ? roles.commsLead : incident.comms_lead;

  const result = await query<IncidentRow>(
    `UPDATE skynet.incidents
        SET commander = $2, comms_lead = $3
      WHERE id = $1
      RETURNING *`,
    [incidentId, commander, commsLead],
  );

  const changes: string[] = [];
  if (roles.commander !== undefined && roles.commander !== incident.commander) {
    changes.push(`commander: ${incident.commander ?? '—'} → ${roles.commander ?? '—'}`);
  }
  if (roles.commsLead !== undefined && roles.commsLead !== incident.comms_lead) {
    changes.push(`comms_lead: ${incident.comms_lead ?? '—'} → ${roles.commsLead ?? '—'}`);
  }
  if (changes.length > 0) {
    await recordTimelineEvent(incidentId, 'role', `Roles updated (${changes.join('; ')})`, {
      actor,
      metadata: { commander, comms_lead: commsLead },
    });
  }

  const updated = result.rows[0];
  if (!updated) throw new Error(`incident ${incidentId} not found`);
  return updated;
}

/**
 * Record that the operator has been prompted to update the public status page
 * for this incident. Idempotent — only the first prompt is logged.
 */
export async function markStatusPagePrompted(incidentId: number): Promise<void> {
  const result = await query(
    `UPDATE skynet.incidents
        SET status_page_prompted = TRUE
      WHERE id = $1 AND status_page_prompted = FALSE`,
    [incidentId],
  );
  if ((result.rowCount ?? 0) > 0) {
    await recordTimelineEvent(incidentId, 'status_page_prompt',
      'Operator prompted to publish a status page update',
      { actor: 'status-page' },
    );
  }
}

/**
 * Best-effort wrapper for the ingest path: incident reporting from agents is
 * critical and must never 500 because the workflow tables are missing (e.g.
 * migration 158 not yet applied) or a capture query fails. Logs and swallows.
 */
export async function tryWorkflowCapture(incidentId: number, isNew: boolean): Promise<boolean> {
  let prompted = false;
  try {
    if (isNew) {
      const incident = await getIncidentById(incidentId);
      await recordTimelineEvent(incidentId, 'declared',
        `Incident declared (${incident?.severity ?? 'unknown'} severity)`,
        { actor: 'incident-ingest', metadata: { type: incident?.type } },
      );
      await captureNodeState(incidentId);
      // #748: draft the first stakeholder summary at declaration time.
      const { tryAutoDraftSummary } = await import('./incident-summaries');
      await tryAutoDraftSummary(incidentId, 'declared');
      if (incident && shouldPromptStatusPage(incident)) {
        await markStatusPagePrompted(incidentId);
        prompted = true; // caller surfaces the status-page prompt
      }
    }
    await captureRelatedAlerts(incidentId);
  } catch (err) {
    logger.warn('Incident workflow capture failed (non-fatal)', {
      incidentId,
      error: String(err),
    });
  }
  return prompted;
}

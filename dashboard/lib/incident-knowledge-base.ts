/**
 * Operational memory — incident knowledge base for AI agents (#752).
 *
 * Distills resolved incidents into a searchable knowledge base
 * (skynet.incident_knowledge, migration 173) that AI agents — the alert
 * investigator (#746), the runbook engine (#751), operator chatbots — query
 * for context during new incidents:
 *
 *   1. Auto-capture — when an incident's lifecycle reaches 'resolved'
 *      (lib/incident-workflow.ts), tryRecordResolution() builds an entry from
 *      the incident row + timeline and upserts it (one entry per incident;
 *      re-resolutions refresh occurrences/resolution). Best-effort: failures
 *      are logged and swallowed so memory can never break a transition.
 *   2. Curation — operators add manual entries and refine root_cause /
 *      resolution / tags via the API. Auto entries ship root_cause NULL:
 *      at capture time the system knows what happened and what fixed it,
 *      rarely why.
 *   3. Query — searchKnowledge() filters/ranks via the generated tsvector
 *      column; getAgentContext() ranks past incidents against a new one
 *      (same type first, then title similarity) and formatEntriesForAgent()
 *      renders a compact markdown block suitable for an agent prompt.
 *
 * The pure helpers (summary/resolution/tag derivation, agent formatter) are
 * DB-free so they can be unit-tested; the DB functions use the resilient
 * client like lib/incident-summaries.ts.
 */

import { query } from './db';
import { logger } from './logger';
import {
  getIncidentTimeline,
  type IncidentRow,
  type IncidentTimelineEvent,
} from './incident-workflow';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const KNOWLEDGE_SOURCES = ['auto', 'manual'] as const;
export type KnowledgeSource = (typeof KNOWLEDGE_SOURCES)[number];

export const MAX_SEARCH_LIMIT = 100;
const MAX_AGENT_CONTEXT_ENTRIES = 10;

export interface KnowledgeEntryRow {
  id: number;
  incident_id: number | null;
  incident_type: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  summary: string;
  root_cause: string | null;
  resolution: string;
  tags: string[];
  occurrences: number;
  time_to_resolve_seconds: number | null;
  node_name: string | null;
  source: KnowledgeSource;
  created_at: string;
  updated_at: string;
}

/** Fields distilled from a resolved incident, before persistence. */
export interface DistilledEntry {
  incident_type: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  summary: string;
  root_cause: string | null;
  resolution: string;
  tags: string[];
  occurrences: number;
  time_to_resolve_seconds: number | null;
  node_name: string | null;
}

export function isKnowledgeSource(value: string): value is KnowledgeSource {
  return (KNOWLEDGE_SOURCES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested without a DB)
// ---------------------------------------------------------------------------

/**
 * Normalize a tag list: lowercase, trim, drop empties/overlong/duplicates.
 * Tags are matched exactly by the API, so normalization keeps the tag space
 * small and predictable.
 */
export function normalizeTags(tags: unknown[]): string[] {
  const seen = new Set<string>();
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const tag = raw.trim().toLowerCase().replace(/\s+/g, '-');
    if (tag.length === 0 || tag.length > 50) continue;
    seen.add(tag);
  }
  return [...seen];
}

/**
 * Derive tags from the incident row + timeline. Always includes the incident
 * type and severity; adds outcome hints an agent would filter on:
 * auto-healed / manual-resolution, recurring, heal action.
 */
export function deriveTags(
  incident: Pick<IncidentRow, 'type' | 'severity' | 'occurrence_count' | 'heal_action' | 'heal_success'>,
): string[] {
  return normalizeTags([
    incident.type,
    incident.severity,
    incident.occurrence_count > 1 ? 'recurring' : null,
    incident.heal_success === true ? 'auto-healed' : null,
    incident.heal_success === false ? 'manual-resolution' : null,
    incident.heal_action && incident.heal_action !== 'none' ? incident.heal_action : null,
  ].filter((t): t is string => typeof t === 'string'));
}

/** Seconds from first detection to resolution; null when either end is missing. */
export function computeTimeToResolve(
  incident: Pick<IncidentRow, 'first_seen' | 'detected_at' | 'declared_at' | 'resolved_at'>,
): number | null {
  const start = incident.declared_at ?? incident.first_seen ?? incident.detected_at;
  if (!start || !incident.resolved_at) return null;
  const seconds = Math.round(
    (new Date(incident.resolved_at).getTime() - new Date(start).getTime()) / 1000,
  );
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/** One-paragraph "what happened" for the entry. */
export function buildEntrySummary(
  incident: Pick<IncidentRow, 'type' | 'severity' | 'title' | 'message' | 'occurrence_count' | 'node_name' | 'node_id'>,
  timeToResolveSeconds: number | null,
): string {
  const where = incident.node_name ?? incident.node_id ?? 'unknown node';
  const what = incident.message ?? incident.title ?? incident.type;
  const bits = [
    `${incident.severity} ${incident.type} on ${where}: ${what}.`,
    incident.occurrence_count > 1 ? `Recurred ${incident.occurrence_count} times.` : null,
    timeToResolveSeconds != null
      ? `Resolved after ${formatDuration(timeToResolveSeconds)}.`
      : null,
  ];
  return bits.filter(Boolean).join(' ');
}

/**
 * "What resolved it" from the heal bookkeeping + timeline: the auto-heal
 * action and its outcome when present, otherwise the lifecycle resolution
 * itself. Auto entries state facts only — root-cause analysis is left to
 * postmortems and operator refinement.
 */
export function buildEntryResolution(
  incident: Pick<IncidentRow, 'heal_action' | 'heal_success' | 'heal_attempts'>,
  events: IncidentTimelineEvent[],
): string {
  if (incident.heal_action && incident.heal_action !== 'none') {
    const outcome =
      incident.heal_success === true ? 'succeeded' :
      incident.heal_success === false ? 'did not resolve it' : 'outcome unknown';
    return (
      `Auto-heal "${incident.heal_action}" ${outcome}` +
      ` (${incident.heal_attempts} attempt${incident.heal_attempts === 1 ? '' : 's'});` +
      ' incident later marked resolved.'
    );
  }
  const notes = events.filter((e) => e.event_type === 'note');
  const lastNote = notes[notes.length - 1];
  if (lastNote) {
    return `Resolved by operator. Last operator note: ${lastNote.message.slice(0, 300)}`;
  }
  return 'Resolved by operator; no remediation steps recorded.';
}

/** Assemble the full distilled entry from the incident row + timeline. */
export function distillIncident(
  incident: IncidentRow,
  events: IncidentTimelineEvent[],
): DistilledEntry {
  const timeToResolveSeconds = computeTimeToResolve(incident);
  return {
    incident_type: incident.type,
    severity: incident.severity,
    title: (incident.title ?? incident.message ?? `${incident.type} incident #${incident.id}`).slice(0, 500),
    summary: buildEntrySummary(incident, timeToResolveSeconds),
    root_cause: null, // refined later via the API; auto-capture states facts only
    resolution: buildEntryResolution(incident, events),
    tags: deriveTags(incident),
    occurrences: incident.occurrence_count,
    time_to_resolve_seconds: timeToResolveSeconds,
    node_name: incident.node_name ?? null,
  };
}

/**
 * Render entries as a compact markdown block for an agent prompt. Deterministic
 * and bounded (callers pass an already-limited list) so it is safe to embed in
 * LLM context.
 */
export function formatEntriesForAgent(entries: KnowledgeEntryRow[]): string {
  if (entries.length === 0) {
    return 'No similar past incidents found in the knowledge base.';
  }
  const lines = ['## Relevant past incidents (operational memory)', ''];
  for (const e of entries) {
    lines.push(
      `### [#${e.id}] ${e.title}`,
      `- Type: ${e.incident_type} | Severity: ${e.severity} | Seen: ${e.occurrences}x` +
        (e.time_to_resolve_seconds != null
          ? ` | Resolved in ${formatDuration(e.time_to_resolve_seconds)}`
          : ''),
      `- What happened: ${e.summary}`,
      `- Root cause: ${e.root_cause ?? 'unknown'}`,
      `- Resolution: ${e.resolution}`,
      `- Tags: ${e.tags.join(', ') || 'none'}`,
      '',
    );
  }
  return lines.join('\n').trimEnd();
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

// ---------------------------------------------------------------------------
// DB-backed operations
// ---------------------------------------------------------------------------

/**
 * Distill a resolved incident into a knowledge entry and upsert it. Called by
 * the workflow when the lifecycle reaches 'resolved'; re-resolution of the
 * same incident refreshes occurrences/summary/resolution in place while
 * keeping any operator-refined root_cause.
 */
export async function recordIncidentResolution(incidentId: number): Promise<number | null> {
  const incidentResult = await query<IncidentRow>(
    `SELECT i.*, n.name AS node_name
       FROM skynet.incidents i
       LEFT JOIN skynet.nodes n ON i.node_id = n.id
      WHERE i.id = $1`,
    [incidentId],
  );
  const incident = incidentResult.rows[0];
  if (!incident) return null;

  const events = await getIncidentTimeline(incidentId);
  const entry = distillIncident(incident, events);

  const result = await query<{ id: number }>(
    `INSERT INTO skynet.incident_knowledge
       (incident_id, incident_type, severity, title, summary, root_cause, resolution,
        tags, occurrences, time_to_resolve_seconds, node_name, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'auto')
     ON CONFLICT (incident_id) WHERE incident_id IS NOT NULL
     DO UPDATE SET
       severity = EXCLUDED.severity,
       title = EXCLUDED.title,
       summary = EXCLUDED.summary,
       resolution = EXCLUDED.resolution,
       tags = EXCLUDED.tags,
       occurrences = EXCLUDED.occurrences,
       time_to_resolve_seconds = EXCLUDED.time_to_resolve_seconds,
       node_name = EXCLUDED.node_name,
       updated_at = NOW()
     RETURNING id`,
    [
      incidentId,
      entry.incident_type,
      entry.severity,
      entry.title,
      entry.summary,
      entry.root_cause,
      entry.resolution,
      entry.tags,
      entry.occurrences,
      entry.time_to_resolve_seconds,
      entry.node_name,
    ],
  );
  return result.rows[0]?.id ?? null;
}

/**
 * Best-effort wrapper for the lifecycle-transition path: resolving an incident
 * must never fail because the knowledge table is missing (migration 173 not
 * yet applied) or a query fails. Logs and swallows.
 */
export async function tryRecordResolution(incidentId: number): Promise<void> {
  try {
    await recordIncidentResolution(incidentId);
  } catch (err) {
    logger.warn('Knowledge-base capture failed (non-fatal)', {
      incidentId,
      error: String(err),
    });
  }
}

export interface KnowledgeSearch {
  q?: string;
  type?: string;
  severity?: 'critical' | 'warning' | 'info';
  tag?: string;
  limit?: number;
}

/**
 * Search the knowledge base. Free-text `q` uses the generated tsvector column
 * (plainto_tsquery, ranked by ts_rank then recency); structured filters
 * combine with it. Returns newest/highest-ranked first.
 */
export async function searchKnowledge(search: KnowledgeSearch): Promise<KnowledgeEntryRow[]> {
  const limit = Math.min(Math.max(Math.floor(search.limit ?? 20) || 20, 1), MAX_SEARCH_LIMIT);
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (search.q) {
    params.push(search.q);
    clauses.push(`search @@ plainto_tsquery('english', $${params.length})`);
  }
  if (search.type) {
    params.push(search.type);
    clauses.push(`incident_type = $${params.length}`);
  }
  if (search.severity) {
    params.push(search.severity);
    clauses.push(`severity = $${params.length}`);
  }
  if (search.tag) {
    params.push(search.tag.trim().toLowerCase());
    clauses.push(`tags @> ARRAY[$${params.length}]::text[]`);
  }

  params.push(limit);
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const order = search.q
    ? `ts_rank(search, plainto_tsquery('english', $1)) DESC, updated_at DESC`
    : 'updated_at DESC';

  const result = await query<KnowledgeEntryRow>(
    `SELECT id, incident_id, incident_type, severity, title, summary, root_cause,
            resolution, tags, occurrences, time_to_resolve_seconds, node_name,
            source, created_at, updated_at
       FROM skynet.incident_knowledge
       ${where}
       ORDER BY ${order}
       LIMIT $${params.length}`,
    params,
  );
  return result.rows;
}

/**
 * Context for a new incident, aimed at AI agents: same-type entries first
 * (most actionable), then free-text matches on the title/message. Deduped,
 * capped at MAX_AGENT_CONTEXT_ENTRIES by default.
 */
export async function getAgentContext(input: {
  type?: string;
  title?: string;
  limit?: number;
}): Promise<KnowledgeEntryRow[]> {
  const limit = Math.min(
    Math.max(Math.floor(input.limit ?? MAX_AGENT_CONTEXT_ENTRIES) || MAX_AGENT_CONTEXT_ENTRIES, 1),
    MAX_SEARCH_LIMIT,
  );
  const byId = new Map<number, KnowledgeEntryRow>();

  if (input.type) {
    for (const row of await searchKnowledge({ type: input.type, limit })) {
      byId.set(row.id, row);
    }
  }
  if (input.title && byId.size < limit) {
    for (const row of await searchKnowledge({ q: input.title, limit })) {
      if (!byId.has(row.id)) byId.set(row.id, row);
      if (byId.size >= limit) break;
    }
  }
  if (!input.type && !input.title) {
    for (const row of await searchKnowledge({ limit })) {
      byId.set(row.id, row);
    }
  }
  return [...byId.values()].slice(0, limit);
}

/** Insert a manual (operator-curated) entry. */
export async function createKnowledgeEntry(input: {
  incidentType: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  summary: string;
  rootCause?: string | null;
  resolution: string;
  tags?: string[];
  nodeName?: string | null;
}): Promise<KnowledgeEntryRow | null> {
  const result = await query<KnowledgeEntryRow>(
    `INSERT INTO skynet.incident_knowledge
       (incident_id, incident_type, severity, title, summary, root_cause, resolution,
        tags, occurrences, node_name, source)
     VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, 1, $8, 'manual')
     RETURNING id, incident_id, incident_type, severity, title, summary, root_cause,
               resolution, tags, occurrences, time_to_resolve_seconds, node_name,
               source, created_at, updated_at`,
    [
      input.incidentType,
      input.severity,
      input.title,
      input.summary,
      input.rootCause ?? null,
      input.resolution,
      normalizeTags(input.tags ?? []),
      input.nodeName ?? null,
    ],
  );
  return result.rows[0] ?? null;
}

/**
 * Refine the curatable fields of an entry (root_cause, resolution, summary,
 * tags). Only the supplied fields change; returns the updated row or null
 * when the entry does not exist.
 */
export async function updateKnowledgeEntry(
  id: number,
  fields: {
    summary?: string;
    rootCause?: string | null;
    resolution?: string;
    tags?: string[];
  },
): Promise<KnowledgeEntryRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (fields.summary !== undefined) {
    params.push(fields.summary);
    sets.push(`summary = $${params.length}`);
  }
  if (fields.rootCause !== undefined) {
    params.push(fields.rootCause);
    sets.push(`root_cause = $${params.length}`);
  }
  if (fields.resolution !== undefined) {
    params.push(fields.resolution);
    sets.push(`resolution = $${params.length}`);
  }
  if (fields.tags !== undefined) {
    params.push(normalizeTags(fields.tags));
    sets.push(`tags = $${params.length}`);
  }
  if (sets.length === 0) return null;

  params.push(id);
  const result = await query<KnowledgeEntryRow>(
    `UPDATE skynet.incident_knowledge
        SET ${sets.join(', ')}, updated_at = NOW()
      WHERE id = $${params.length}
      RETURNING id, incident_id, incident_type, severity, title, summary, root_cause,
                resolution, tags, occurrences, time_to_resolve_seconds, node_name,
                source, created_at, updated_at`,
    params,
  );
  return result.rows[0] ?? null;
}

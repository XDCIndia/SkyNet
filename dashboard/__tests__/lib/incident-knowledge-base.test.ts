/**
 * Unit tests for the pure helpers of lib/incident-knowledge-base.ts (#752):
 * tag derivation/normalization, time-to-resolve, summary/resolution
 * distillation, and the agent-context formatter. DB-backed functions are not
 * exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  buildEntryResolution,
  buildEntrySummary,
  computeTimeToResolve,
  deriveTags,
  distillIncident,
  formatEntriesForAgent,
  isKnowledgeSource,
  normalizeTags,
  type KnowledgeEntryRow,
} from '@/lib/incident-knowledge-base';
import type { IncidentRow, IncidentTimelineEvent } from '@/lib/incident-workflow';

function makeIncident(overrides: Partial<IncidentRow> = {}): IncidentRow {
  return {
    id: 42,
    node_id: 'node-uuid-1',
    type: 'sync_stall',
    severity: 'critical',
    title: 'Node stalled at block 81234567',
    message: 'Block height unchanged for 15 minutes',
    status: 'resolved',
    lifecycle: 'resolved',
    commander: 'alice',
    comms_lead: 'bob',
    first_seen: '2026-07-26T10:00:00.000Z',
    last_seen: '2026-07-26T10:45:00.000Z',
    detected_at: '2026-07-26T10:00:00.000Z',
    declared_at: '2026-07-26T10:00:00.000Z',
    mitigating_at: '2026-07-26T10:20:00.000Z',
    resolved_at: '2026-07-26T10:45:00.000Z',
    occurrence_count: 3,
    heal_action: 'restart-client',
    heal_success: true,
    heal_attempts: 1,
    postmortem_draft: null,
    status_page_prompted: true,
    node_name: 'mn-east-1',
    ...overrides,
  };
}

function makeEvent(overrides: Partial<IncidentTimelineEvent> = {}): IncidentTimelineEvent {
  return {
    id: 1,
    incident_id: 42,
    event_type: 'declared',
    message: 'Incident declared (critical severity)',
    actor: 'incident-ingest',
    metadata: {},
    occurred_at: '2026-07-26T10:00:00.000Z',
    ...overrides,
  };
}

function makeEntry(overrides: Partial<KnowledgeEntryRow> = {}): KnowledgeEntryRow {
  return {
    id: 7,
    incident_id: 42,
    incident_type: 'sync_stall',
    severity: 'critical',
    title: 'Node stalled at block 81234567',
    summary: 'critical sync_stall on mn-east-1: Block height unchanged for 15 minutes.',
    root_cause: null,
    resolution: 'Auto-heal "restart-client" succeeded (1 attempt); incident later marked resolved.',
    tags: ['sync_stall', 'critical', 'recurring', 'auto-healed', 'restart-client'],
    occurrences: 3,
    time_to_resolve_seconds: 2700,
    node_name: 'mn-east-1',
    source: 'auto',
    created_at: '2026-07-26T10:45:00.000Z',
    updated_at: '2026-07-26T10:45:00.000Z',
    ...overrides,
  };
}

describe('isKnowledgeSource', () => {
  it('accepts the known sources and rejects anything else', () => {
    expect(isKnowledgeSource('auto')).toBe(true);
    expect(isKnowledgeSource('manual')).toBe(true);
    expect(isKnowledgeSource('robot')).toBe(false);
    expect(isKnowledgeSource('')).toBe(false);
  });
});

describe('normalizeTags', () => {
  it('lowercases, trims, dedupes, and drops empties/non-strings/overlong tags', () => {
    expect(
      normalizeTags([' Sync_Stall ', 'critical', 'CRITICAL', '', '  ', 7, null, 'x'.repeat(51), 'peer drop']),
    ).toEqual(['sync_stall', 'critical', 'peer-drop']);
  });

  it('returns an empty array for empty input', () => {
    expect(normalizeTags([])).toEqual([]);
  });
});

describe('deriveTags', () => {
  it('includes type, severity, recurrence, heal outcome, and heal action', () => {
    expect(deriveTags(makeIncident())).toEqual([
      'sync_stall',
      'critical',
      'recurring',
      'auto-healed',
      'restart-client',
    ]);
  });

  it('marks failed heals as manual-resolution', () => {
    const tags = deriveTags(makeIncident({ heal_success: false, occurrence_count: 1 }));
    expect(tags).toContain('manual-resolution');
    expect(tags).not.toContain('auto-healed');
    expect(tags).not.toContain('recurring');
  });

  it('omits heal tags when no heal action was taken', () => {
    const tags = deriveTags(makeIncident({ heal_action: 'none', heal_success: null, occurrence_count: 1 }));
    expect(tags).toEqual(['sync_stall', 'critical']);
  });
});

describe('computeTimeToResolve', () => {
  it('returns seconds from declaration to resolution', () => {
    expect(computeTimeToResolve(makeIncident())).toBe(2700);
  });

  it('falls back to first_seen/detected_at when declared_at is missing', () => {
    expect(computeTimeToResolve(makeIncident({ declared_at: null }))).toBe(2700);
  });

  it('returns null without a resolution timestamp', () => {
    expect(computeTimeToResolve(makeIncident({ resolved_at: null }))).toBeNull();
  });

  it('returns null when the range is negative or unparseable', () => {
    expect(
      computeTimeToResolve(makeIncident({ resolved_at: '2026-07-26T09:00:00.000Z' })),
    ).toBeNull();
    expect(computeTimeToResolve(makeIncident({ declared_at: 'not-a-date' }))).toBeNull();
  });
});

describe('buildEntrySummary', () => {
  it('states severity, type, node, message, recurrence, and duration', () => {
    const summary = buildEntrySummary(makeIncident(), 2700);
    expect(summary).toBe(
      'critical sync_stall on mn-east-1: Block height unchanged for 15 minutes. ' +
      'Recurred 3 times. Resolved after 45m.',
    );
  });

  it('omits recurrence and duration when absent', () => {
    const summary = buildEntrySummary(makeIncident({ occurrence_count: 1 }), null);
    expect(summary).toBe(
      'critical sync_stall on mn-east-1: Block height unchanged for 15 minutes.',
    );
  });

  it('falls back to the node id and type when name/message are missing', () => {
    const summary = buildEntrySummary(
      makeIncident({ node_name: undefined, message: null, title: null, occurrence_count: 1 }),
      null,
    );
    expect(summary).toBe('critical sync_stall on node-uuid-1: sync_stall.');
  });
});

describe('buildEntryResolution', () => {
  it('reports a successful auto-heal with attempt count', () => {
    expect(buildEntryResolution(makeIncident(), [])).toBe(
      'Auto-heal "restart-client" succeeded (1 attempt); incident later marked resolved.',
    );
  });

  it('reports a failed auto-heal and pluralizes attempts', () => {
    expect(buildEntryResolution(makeIncident({ heal_success: false, heal_attempts: 2 }), [])).toBe(
      'Auto-heal "restart-client" did not resolve it (2 attempts); incident later marked resolved.',
    );
  });

  it('uses the last operator note when no heal action was taken', () => {
    const events = [
      makeEvent({ id: 1, event_type: 'note', message: 'reran the migration by hand' }),
      makeEvent({ id: 2, event_type: 'note', message: 'fixed by resyncing from snapshot' }),
    ];
    expect(buildEntryResolution(makeIncident({ heal_action: 'none', heal_success: null }), events)).toBe(
      'Resolved by operator. Last operator note: fixed by resyncing from snapshot',
    );
  });

  it('states that nothing was recorded when there is no heal and no notes', () => {
    expect(buildEntryResolution(makeIncident({ heal_action: null, heal_success: null }), [])).toBe(
      'Resolved by operator; no remediation steps recorded.',
    );
  });
});

describe('distillIncident', () => {
  it('assembles the full entry and leaves root_cause null for refinement', () => {
    const entry = distillIncident(makeIncident(), [makeEvent()]);
    expect(entry).toEqual({
      incident_type: 'sync_stall',
      severity: 'critical',
      title: 'Node stalled at block 81234567',
      summary:
        'critical sync_stall on mn-east-1: Block height unchanged for 15 minutes. ' +
        'Recurred 3 times. Resolved after 45m.',
      root_cause: null,
      resolution: 'Auto-heal "restart-client" succeeded (1 attempt); incident later marked resolved.',
      tags: ['sync_stall', 'critical', 'recurring', 'auto-healed', 'restart-client'],
      occurrences: 3,
      time_to_resolve_seconds: 2700,
      node_name: 'mn-east-1',
    });
  });

  it('falls back to a generated title when title and message are missing', () => {
    const entry = distillIncident(makeIncident({ title: null, message: null }), []);
    expect(entry.title).toBe('sync_stall incident #42');
  });
});

describe('formatEntriesForAgent', () => {
  it('renders a markdown block per entry with all sections', () => {
    const text = formatEntriesForAgent([makeEntry(), makeEntry({ id: 8, title: 'Peers dropped to zero' })]);
    expect(text).toContain('## Relevant past incidents (operational memory)');
    expect(text).toContain('### [#7] Node stalled at block 81234567');
    expect(text).toContain('### [#8] Peers dropped to zero');
    expect(text).toContain('- Root cause: unknown');
    expect(text).toContain('- Resolution: Auto-heal "restart-client" succeeded');
    expect(text).toContain('| Seen: 3x | Resolved in 45m');
    expect(text).toContain('- Tags: sync_stall, critical, recurring, auto-healed, restart-client');
  });

  it('renders an explicit empty state', () => {
    expect(formatEntriesForAgent([])).toBe('No similar past incidents found in the knowledge base.');
  });

  it('omits the duration segment when time_to_resolve is unknown', () => {
    const text = formatEntriesForAgent([makeEntry({ time_to_resolve_seconds: null })]);
    expect(text).toContain('| Seen: 3x');
    expect(text).not.toContain('Resolved in');
  });
});

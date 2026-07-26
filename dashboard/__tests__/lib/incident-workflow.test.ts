/**
 * Unit tests for the pure helpers of lib/incident-workflow.ts (#645):
 * lifecycle transition rules, status-page prompt rule, and the auto-drafted
 * postmortem renderer. DB-backed functions are not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  buildPostmortemDraft,
  canTransitionLifecycle,
  isIncidentLifecycle,
  shouldPromptStatusPage,
  INCIDENT_LIFECYCLE_STATES,
  type IncidentRow,
  type IncidentTimelineEvent,
} from '@/lib/incident-workflow';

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
    last_seen: '2026-07-26T11:00:00.000Z',
    detected_at: '2026-07-26T10:00:00.000Z',
    declared_at: '2026-07-26T10:00:00.000Z',
    mitigating_at: '2026-07-26T10:20:00.000Z',
    resolved_at: '2026-07-26T11:00:00.000Z',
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

describe('incident lifecycle transitions (#645)', () => {
  it('exposes exactly the declared → mitigating → resolved states', () => {
    expect(INCIDENT_LIFECYCLE_STATES).toEqual(['declared', 'mitigating', 'resolved']);
  });

  it('allows forward transitions only', () => {
    expect(canTransitionLifecycle('declared', 'mitigating')).toBe(true);
    expect(canTransitionLifecycle('declared', 'resolved')).toBe(true);
    expect(canTransitionLifecycle('mitigating', 'resolved')).toBe(true);
  });

  it('rejects backward transitions and self-loops', () => {
    expect(canTransitionLifecycle('mitigating', 'declared')).toBe(false);
    expect(canTransitionLifecycle('resolved', 'declared')).toBe(false);
    expect(canTransitionLifecycle('resolved', 'mitigating')).toBe(false);
    expect(canTransitionLifecycle('declared', 'declared')).toBe(false);
    expect(canTransitionLifecycle('mitigating', 'mitigating')).toBe(false);
    expect(canTransitionLifecycle('resolved', 'resolved')).toBe(false);
  });

  it('validates lifecycle strings', () => {
    expect(isIncidentLifecycle('declared')).toBe(true);
    expect(isIncidentLifecycle('mitigating')).toBe(true);
    expect(isIncidentLifecycle('resolved')).toBe(true);
    expect(isIncidentLifecycle('open')).toBe(false);
    expect(isIncidentLifecycle('')).toBe(false);
  });
});

describe('status-page prompting (#645)', () => {
  it('prompts for a critical open incident that has not been prompted', () => {
    expect(
      shouldPromptStatusPage({ severity: 'critical', lifecycle: 'declared', status_page_prompted: false }),
    ).toBe(true);
    expect(
      shouldPromptStatusPage({ severity: 'critical', lifecycle: 'mitigating', status_page_prompted: false }),
    ).toBe(true);
  });

  it('does not prompt for non-critical incidents', () => {
    expect(
      shouldPromptStatusPage({ severity: 'warning', lifecycle: 'declared', status_page_prompted: false }),
    ).toBe(false);
    expect(
      shouldPromptStatusPage({ severity: 'info', lifecycle: 'declared', status_page_prompted: false }),
    ).toBe(false);
  });

  it('does not prompt once resolved or already prompted', () => {
    expect(
      shouldPromptStatusPage({ severity: 'critical', lifecycle: 'resolved', status_page_prompted: false }),
    ).toBe(false);
    expect(
      shouldPromptStatusPage({ severity: 'critical', lifecycle: 'declared', status_page_prompted: true }),
    ).toBe(false);
  });
});

describe('auto-drafted postmortem (#645)', () => {
  it('renders header facts: title, id, node, severity, roles, occurrences', () => {
    const draft = buildPostmortemDraft(makeIncident(), []);
    expect(draft).toContain('# Postmortem (draft): Node stalled at block 81234567');
    expect(draft).toContain('#42 (sync_stall)');
    expect(draft).toContain('mn-east-1');
    expect(draft).toContain('**Severity**: critical');
    expect(draft).toContain('**Commander**: alice');
    expect(draft).toContain('**Comms lead**: bob');
    expect(draft).toContain('**Occurrences**: 3 (heal attempts: 1, action: restart-client, success: yes)');
  });

  it('renders the lifecycle chain with declared/mitigating/resolved timestamps', () => {
    const draft = buildPostmortemDraft(makeIncident(), []);
    expect(draft).toContain('declared 2026-07-26T10:00:00.000Z');
    expect(draft).toContain('mitigating 2026-07-26T10:20:00.000Z');
    expect(draft).toContain('resolved 2026-07-26T11:00:00.000Z');
  });

  it('lists every timeline event in order with type and actor', () => {
    const events = [
      makeEvent(),
      makeEvent({
        id: 2,
        event_type: 'alert',
        message: 'Sync stall detected on mn-east-1',
        actor: 'alert-engine',
        occurred_at: '2026-07-26T10:05:00.000Z',
      }),
      makeEvent({
        id: 3,
        event_type: 'lifecycle',
        message: 'Lifecycle declared → mitigating',
        actor: 'alice',
        occurred_at: '2026-07-26T10:20:00.000Z',
      }),
    ];
    const draft = buildPostmortemDraft(makeIncident(), events);
    const declaredIdx = draft.indexOf('[declared] Incident declared (critical severity) (incident-ingest)');
    const alertIdx = draft.indexOf('[alert] Sync stall detected on mn-east-1 (alert-engine)');
    const lifecycleIdx = draft.indexOf('[lifecycle] Lifecycle declared → mitigating (alice)');
    expect(declaredIdx).toBeGreaterThan(-1);
    expect(alertIdx).toBeGreaterThan(declaredIdx);
    expect(lifecycleIdx).toBeGreaterThan(alertIdx);
  });

  it('handles an empty timeline and missing optional fields', () => {
    const draft = buildPostmortemDraft(
      makeIncident({ mitigating_at: null, commander: null, comms_lead: null, node_name: undefined }),
      [],
    );
    expect(draft).toContain('(no timeline events captured)');
    expect(draft).toContain('**Commander**: —');
    expect(draft).not.toContain('mitigating 2026');
    expect(draft).toContain('## Action items');
  });
});

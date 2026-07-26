/**
 * Unit tests for the pure helpers of lib/incident-summaries.ts (#748):
 * tone templates, the deterministic summary-draft renderer, and the Telegram
 * formatter. DB-backed functions are not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  buildSummaryDraft,
  formatSummaryForTelegram,
  isPublishChannel,
  isSummaryTone,
  summaryTitle,
  PUBLISH_CHANNELS,
  SUMMARY_TONES,
  TONE_TEMPLATES,
  type IncidentSummaryRow,
} from '@/lib/incident-summaries';
import type { IncidentRow, IncidentTimelineEvent } from '@/lib/incident-workflow';

function makeIncident(overrides: Partial<IncidentRow> = {}): IncidentRow {
  return {
    id: 42,
    node_id: 'node-uuid-1',
    type: 'sync_stall',
    severity: 'critical',
    title: 'Node stalled at block 81234567',
    message: 'Block height unchanged for 15 minutes',
    status: 'open',
    lifecycle: 'mitigating',
    commander: 'alice',
    comms_lead: 'bob',
    first_seen: '2026-07-26T10:00:00.000Z',
    last_seen: '2026-07-26T10:30:00.000Z',
    detected_at: '2026-07-26T10:00:00.000Z',
    declared_at: '2026-07-26T10:00:00.000Z',
    mitigating_at: '2026-07-26T10:20:00.000Z',
    resolved_at: null,
    occurrence_count: 2,
    heal_action: 'restart-client',
    heal_success: null,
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

const TIMELINE: IncidentTimelineEvent[] = [
  makeEvent(),
  makeEvent({
    id: 2,
    event_type: 'alert',
    message: 'Sync stall alert fired',
    occurred_at: '2026-07-26T10:05:00.000Z',
  }),
  makeEvent({
    id: 3,
    event_type: 'lifecycle',
    message: 'Lifecycle declared → mitigating',
    occurred_at: '2026-07-26T10:20:00.000Z',
  }),
];

describe('summary tone vocabulary (#748)', () => {
  it('exposes exactly the public / technical / executive tones', () => {
    expect(SUMMARY_TONES).toEqual(['public', 'technical', 'executive']);
    expect(Object.keys(TONE_TEMPLATES).sort()).toEqual([...SUMMARY_TONES].sort());
  });

  it('validates tone and channel strings', () => {
    expect(isSummaryTone('public')).toBe(true);
    expect(isSummaryTone('formal')).toBe(false);
    expect(isPublishChannel('status_page')).toBe(true);
    expect(isPublishChannel('email')).toBe(false);
    expect(PUBLISH_CHANNELS).toEqual(['status_page', 'telegram']);
  });

  it('marks only the technical tone as full-timeline + internals', () => {
    expect(TONE_TEMPLATES.technical.includeFullTimeline).toBe(true);
    expect(TONE_TEMPLATES.technical.includeInternals).toBe(true);
    expect(TONE_TEMPLATES.public.includeFullTimeline).toBe(false);
    expect(TONE_TEMPLATES.public.includeInternals).toBe(false);
    expect(TONE_TEMPLATES.executive.includeFullTimeline).toBe(false);
  });
});

describe('summaryTitle', () => {
  it('prefers the incident title and falls back to message / id', () => {
    expect(summaryTitle(makeIncident())).toBe('Node stalled at block 81234567');
    expect(summaryTitle(makeIncident({ title: null }))).toBe('Block height unchanged for 15 minutes');
    expect(summaryTitle(makeIncident({ title: null, message: null }))).toBe('Incident #42');
  });

  it('truncates very long titles', () => {
    const long = 'x'.repeat(200);
    const title = summaryTitle(makeIncident({ title: long }));
    expect(title.length).toBe(118);
    expect(title.endsWith('…')).toBe(true);
  });
});

describe('buildSummaryDraft (#748)', () => {
  it('public tone: plain language, no internal IDs, milestones only', () => {
    const draft = buildSummaryDraft(makeIncident(), TIMELINE, 'public');
    expect(draft).toContain('mn-east-1');
    expect(draft).toContain('mitigating');
    expect(draft).not.toContain('node-uuid-1');
    expect(draft).not.toContain('#42');
    // milestones: declared + lifecycle events, not the raw alert
    expect(draft).toContain('Incident declared (critical severity)');
    expect(draft).toContain('Lifecycle declared → mitigating');
    expect(draft).not.toContain('Sync stall alert fired');
    expect(draft).toContain('Next update');
  });

  it('technical tone: internals + full event timeline', () => {
    const draft = buildSummaryDraft(makeIncident(), TIMELINE, 'technical');
    expect(draft).toContain('#42');
    expect(draft).toContain('sync_stall');
    expect(draft).toContain('node-uuid-1');
    expect(draft).toContain('Occurrences: 2');
    expect(draft).toContain('Sync stall alert fired');
    expect(draft).toContain('[alert]');
  });

  it('executive tone: impact-first brief with milestones only', () => {
    const draft = buildSummaryDraft(makeIncident(), TIMELINE, 'executive');
    expect(draft).toContain('Status: MITIGATING');
    expect(draft).toContain('critical severity incident');
    expect(draft).toContain('Key updates:');
    expect(draft).not.toContain('Sync stall alert fired');
    expect(draft).not.toContain('node-uuid-1');
  });

  it('resolved incidents read as resolved and point at the postmortem', () => {
    const draft = buildSummaryDraft(
      makeIncident({ lifecycle: 'resolved', status: 'resolved', resolved_at: '2026-07-26T11:00:00.000Z' }),
      TIMELINE,
      'public',
    );
    expect(draft).toContain('has been resolved');
    expect(draft).toContain('postmortem');
    expect(draft).not.toContain('Next update');
  });

  it('handles an empty timeline', () => {
    const draft = buildSummaryDraft(makeIncident(), [], 'technical');
    expect(draft).toContain('(no timeline events captured yet)');
    const publicDraft = buildSummaryDraft(makeIncident(), [], 'public');
    expect(publicDraft).not.toContain('Key updates:');
  });

  it('is deterministic', () => {
    const a = buildSummaryDraft(makeIncident(), TIMELINE, 'technical');
    const b = buildSummaryDraft(makeIncident(), TIMELINE, 'technical');
    expect(a).toBe(b);
  });
});

describe('formatSummaryForTelegram (#748)', () => {
  const summary = { content: 'Line one <b>not bold</b> & more' } as IncidentSummaryRow;

  it('prefixes an HTML severity/state header and escapes the body', () => {
    const msg = formatSummaryForTelegram(summary, makeIncident());
    expect(msg).toContain('<b>Incident #42 — MITIGATING</b>');
    expect(msg).toContain('&lt;b&gt;not bold&lt;/b&gt; &amp; more');
    expect(msg).not.toContain('<b>not bold</b>');
  });

  it('truncates to the Telegram 4096-character limit', () => {
    const huge = { content: 'y'.repeat(10_000) } as IncidentSummaryRow;
    const msg = formatSummaryForTelegram(huge, makeIncident());
    expect(msg.length).toBeLessThanOrEqual(4096);
  });
});

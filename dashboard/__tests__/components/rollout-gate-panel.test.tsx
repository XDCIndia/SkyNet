/**
 * Tests for app/upgrades/components/RolloutGatePanel.tsx (#415) — surfaces
 * the #731 rollout gate engine (lib/rollout-gate.ts), which shipped with 45
 * tests and no UI consumer. No DOM renderer in this suite (vitest runs in
 * the 'node' environment), so presentational pieces are rendered via
 * react-dom/server, the same approach __tests__/components/toast-confirm-dialog.test.tsx
 * uses for the Toast/ConfirmDialog components this file also relies on.
 */
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  gateStatusMeta,
  GateStatusBadge,
  GateVerdictDetails,
} from '@/app/upgrades/components/RolloutGatePanel';
import type { GateHistoryEntry } from '@/lib/rollout-gate-client';

function entry(overrides: Partial<GateHistoryEntry> = {}): GateHistoryEntry {
  return {
    id: 1,
    plan_id: 7,
    cohort: 'canary',
    status: 'passed',
    node_ids: ['11111111-1111-1111-1111-111111111111'],
    thresholds: null,
    results: {
      status: 'passed',
      total: 1,
      healthy: 1,
      healthyPercent: 100,
      referenceTip: 1000,
      perNode: [{ nodeId: '11111111-1111-1111-1111-111111111111', healthy: true, reasons: [] }],
    },
    healthy_percent: 100,
    evaluated_at: new Date().toISOString(),
    evaluated_by: 'api',
    notes: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('gateStatusMeta', () => {
  it('covers every status the gate engine can produce, plus the pre-evaluation row state', () => {
    expect(gateStatusMeta('passed').label).toBe('Passed');
    expect(gateStatusMeta('failed').label).toBe('Failed');
    expect(gateStatusMeta('halted').label).toBe('Halted');
    expect(gateStatusMeta('pending').label).toBe('Pending');
  });

  it('gives each status a distinct color', () => {
    const colors = new Set(
      (['passed', 'failed', 'halted', 'pending'] as const).map((s) => gateStatusMeta(s).color)
    );
    expect(colors.size).toBe(4);
  });
});

describe('GateStatusBadge', () => {
  it.each(['passed', 'failed', 'halted', 'pending'] as const)('renders the %s state', (status) => {
    const html = renderToStaticMarkup(createElement(GateStatusBadge, { status }));
    expect(html).toContain(gateStatusMeta(status).label);
  });
});

describe('GateVerdictDetails', () => {
  it('renders a passed verdict with its healthy count', () => {
    const html = renderToStaticMarkup(createElement(GateVerdictDetails, { entry: entry() }));
    expect(html).toContain('Passed');
    expect(html).toContain('1/1 healthy');
    expect(html).toContain('100%');
    expect(html).toContain('Healthy');
  });

  it('renders a failed verdict with per-node failure reasons', () => {
    const failed = entry({
      status: 'failed',
      healthy_percent: 0,
      results: {
        status: 'failed',
        total: 2,
        healthy: 1,
        healthyPercent: 50,
        referenceTip: 1000,
        perNode: [
          { nodeId: '11111111-1111-1111-1111-111111111111', healthy: true, reasons: [] },
          {
            nodeId: '22222222-2222-2222-2222-222222222222',
            healthy: false,
            reasons: ['node still syncing', 'peer count 1 below min 3'],
          },
        ],
      },
    });
    const html = renderToStaticMarkup(createElement(GateVerdictDetails, { entry: failed }));
    expect(html).toContain('Failed');
    expect(html).toContain('Unhealthy');
    expect(html).toContain('node still syncing');
    expect(html).toContain('peer count 1 below min 3');
  });

  it('renders a halted verdict — no verifiable metrics — distinctly from failed', () => {
    const halted = entry({
      status: 'halted',
      healthy_percent: 0,
      results: { status: 'halted', total: 1, healthy: 0, healthyPercent: 0, referenceTip: null, perNode: [] },
    });
    const html = renderToStaticMarkup(createElement(GateVerdictDetails, { entry: halted }));
    expect(html).toContain('Halted');
    expect(html).toContain('could not check this cohort');
  });

  it('renders cohort, evaluator and notes', () => {
    const withNotes = entry({ cohort: 'fleet', evaluated_by: 'ops@xdc', notes: 'pre-deploy sanity check' });
    const html = renderToStaticMarkup(createElement(GateVerdictDetails, { entry: withNotes }));
    expect(html).toContain('Full fleet');
    expect(html).toContain('ops@xdc');
    expect(html).toContain('pre-deploy sanity check');
  });
});

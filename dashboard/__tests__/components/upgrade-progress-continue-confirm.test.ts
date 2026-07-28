/**
 * Tests for buildContinueConfirmMessage() in
 * app/upgrades/components/UpgradeProgressPanel.tsx (#415).
 *
 * This drives the ConfirmDialog operators see before "Continue" advances an
 * upgrade plan to its next batch — it must state the latest rollout gate
 * verdict (or its absence) so the confirm step is never a rubber stamp.
 * A confirm step precedes every state change here: the button opens the
 * dialog (setConfirmContinue(true)); only the dialog's onConfirm calls
 * continuePlan(), which is what actually POSTs to
 * /api/upgrades/[id]/continue (see lib/rollout-gate-client.test.ts for that
 * request contract).
 */
import { describe, it, expect } from 'vitest';
import { buildContinueConfirmMessage } from '@/app/upgrades/components/UpgradeProgressPanel';
import type { GateHistoryEntry } from '@/lib/rollout-gate-client';

function gate(overrides: Partial<GateHistoryEntry> = {}): GateHistoryEntry {
  return {
    id: 1,
    plan_id: 7,
    cohort: 'canary',
    status: 'passed',
    node_ids: ['node-a'],
    thresholds: null,
    results: null,
    healthy_percent: 100,
    evaluated_at: new Date().toISOString(),
    evaluated_by: 'api',
    notes: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('buildContinueConfirmMessage', () => {
  it('warns that no gate has run yet when there is no history', () => {
    const msg = buildContinueConfirmMessage(null);
    expect(msg).toContain('No rollout gate has been evaluated');
    expect(msg).toContain('without a health check');
  });

  it('reads as a green light when the latest gate passed', () => {
    const msg = buildContinueConfirmMessage(gate({ status: 'passed', healthy_percent: 100, cohort: 'canary' }));
    expect(msg).toContain('PASSED');
    expect(msg).toContain('100% healthy');
    expect(msg).toContain('canary cohort');
    expect(msg).not.toContain('anyway');
  });

  it('warns explicitly when continuing despite a failed gate', () => {
    const msg = buildContinueConfirmMessage(gate({ status: 'failed', healthy_percent: 40 }));
    expect(msg).toContain('FAILED');
    expect(msg).toContain('40% healthy');
    expect(msg).toContain('even though the gate has not passed');
    expect(msg).toContain('Continue anyway?');
  });

  it('warns explicitly when the gate halted (no verifiable metrics)', () => {
    const msg = buildContinueConfirmMessage(gate({ status: 'halted', healthy_percent: 0, cohort: 'fleet' }));
    expect(msg).toContain('HALTED');
    expect(msg).toContain('fleet cohort');
    expect(msg).toContain('Continue anyway?');
  });
});

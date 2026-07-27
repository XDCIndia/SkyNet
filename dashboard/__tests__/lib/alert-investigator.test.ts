/**
 * Unit tests for the pure helpers of lib/alert-investigator.ts (#746):
 * the trend detector, the deterministic root-cause heuristics, and the
 * evidence-report renderer. DB-backed functions are not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  analyzeInvestigation,
  buildInvestigationReport,
  computeTrend,
  latestValue,
  recommendedActions,
  type InvestigationAlert,
  type InvestigationContext,
  type MetricHistoryPoint,
} from '@/lib/alert-investigator';

function makeAlert(overrides: Partial<InvestigationAlert> = {}): InvestigationAlert {
  return {
    id: 101,
    rule_id: null,
    node_id: 'node-uuid-1',
    node_name: 'mn-east-1',
    rule_type: 'node_offline',
    severity: 'critical',
    title: 'Node offline: mn-east-1',
    message: 'No heartbeat received for 10+ minutes (threshold: 5)',
    status: 'active',
    fingerprint: 'bootstrap:node_offline:node_offline:node-uuid-1',
    triggered_at: '2026-07-26T12:00:00.000Z',
    resolved_at: null,
    ...overrides,
  };
}

function makeMetrics(
  values: Partial<Pick<MetricHistoryPoint, 'cpuPercent' | 'memoryPercent' | 'diskPercent' | 'peerCount' | 'blockHeight'>>[],
): MetricHistoryPoint[] {
  return values.map((v, i) => ({
    collectedAt: new Date(Date.UTC(2026, 6, 26, 10, i)).toISOString(),
    blockHeight: v.blockHeight ?? null,
    peerCount: v.peerCount ?? null,
    cpuPercent: v.cpuPercent ?? null,
    memoryPercent: v.memoryPercent ?? null,
    diskPercent: v.diskPercent ?? null,
  }));
}

function makeCtx(overrides: Partial<InvestigationContext> = {}): InvestigationContext {
  return {
    alert: makeAlert(),
    metricHistory: [],
    correlatedAlerts: [],
    recurrenceCount: 1,
    ...overrides,
  };
}

describe('computeTrend (#746)', () => {
  it('reports insufficient_data for short or empty series', () => {
    expect(computeTrend([])).toBe('insufficient_data');
    expect(computeTrend([1, 2])).toBe('insufficient_data');
    expect(computeTrend([null, null, null])).toBe('insufficient_data');
  });

  it('detects rising, falling and stable series', () => {
    expect(computeTrend([10, 12, 15, 20, 30, 45])).toBe('rising');
    expect(computeTrend([45, 30, 20, 15, 12, 10])).toBe('falling');
    expect(computeTrend([50, 51, 49, 50, 51, 50])).toBe('stable');
  });

  it('ignores null gaps in the series', () => {
    expect(computeTrend([10, null, 15, null, 30, 45])).toBe('rising');
  });
});

describe('latestValue (#746)', () => {
  it('returns the last non-null value', () => {
    expect(latestValue([1, 2, null])).toBe(2);
    expect(latestValue([null, null])).toBeNull();
    expect(latestValue([])).toBeNull();
  });
});

describe('analyzeInvestigation — base evidence (#746)', () => {
  it('always includes the alert itself as evidence', () => {
    const { evidence } = analyzeInvestigation(makeCtx());
    const alertItems = evidence.filter((e) => e.source === 'alert');
    expect(alertItems.length).toBeGreaterThanOrEqual(1);
    expect(alertItems[0]!.summary).toContain('Node offline: mn-east-1');
    expect(alertItems[0]!.summary).toContain('critical');
  });

  it('flags recurrence when the fingerprint fired repeatedly', () => {
    const { evidence } = analyzeInvestigation(makeCtx({ recurrenceCount: 5 }));
    const rec = evidence.find((e) => e.source === 'recurrence');
    expect(rec?.summary).toContain('5 times');
  });

  it('lists correlated active alerts as evidence', () => {
    const { evidence } = analyzeInvestigation(makeCtx({
      correlatedAlerts: [{
        id: 99,
        ruleType: 'peer_count',
        severity: 'warning',
        title: 'Peer drop: mn-east-1',
        triggeredAt: '2026-07-26T11:55:00.000Z',
      }],
    }));
    const corr = evidence.find((e) => e.source === 'correlation');
    expect(corr?.summary).toContain('Peer drop: mn-east-1');
  });
});

describe('analyzeInvestigation — node_offline heuristics (#746)', () => {
  it('blames resource exhaustion when CPU was saturated before the outage', () => {
    const { probableCause, confidence } = analyzeInvestigation(makeCtx({
      metricHistory: makeMetrics([
        { cpuPercent: 60 }, { cpuPercent: 75 }, { cpuPercent: 88 }, { cpuPercent: 97 },
      ]),
    }));
    expect(probableCause).toContain('Resource exhaustion');
    expect(probableCause).toContain('CPU');
    expect(confidence).toBe('medium');
  });

  it('blames memory pressure when memory was near the ceiling', () => {
    const { probableCause } = analyzeInvestigation(makeCtx({
      metricHistory: makeMetrics([{ memoryPercent: 80 }, { memoryPercent: 95 }]),
    }));
    expect(probableCause).toContain('memory');
  });

  it('falls back to host/agent stop when no resource saturation is visible', () => {
    const { probableCause, confidence } = analyzeInvestigation(makeCtx({
      metricHistory: makeMetrics([
        { cpuPercent: 20, memoryPercent: 30, diskPercent: 40 },
        { cpuPercent: 25, memoryPercent: 30, diskPercent: 40 },
      ]),
    }));
    expect(probableCause).toContain('host/agent stop');
    expect(confidence).toBe('low');
  });
});

describe('analyzeInvestigation — sync + peer heuristics (#746)', () => {
  it('sync_stall with disk pressure points at disk writes', () => {
    const { probableCause, confidence } = analyzeInvestigation(makeCtx({
      alert: makeAlert({ rule_type: 'sync_stall', title: 'Sync stall: mn-east-1' }),
      metricHistory: makeMetrics([
        { diskPercent: 91, blockHeight: 100 },
        { diskPercent: 93, blockHeight: 100 },
        { diskPercent: 94, blockHeight: 100 },
      ]),
    }));
    expect(probableCause).toContain('Disk pressure');
    expect(confidence).toBe('medium');
  });

  it('sync_stall with a correlated node_offline alert is a symptom of the outage', () => {
    const { probableCause, confidence } = analyzeInvestigation(makeCtx({
      alert: makeAlert({ rule_type: 'sync_stall' }),
      correlatedAlerts: [{
        id: 100,
        ruleType: 'node_offline',
        severity: 'critical',
        title: 'Node offline: mn-east-1',
        triggeredAt: '2026-07-26T11:50:00.000Z',
      }],
    }));
    expect(probableCause).toContain('sync cannot progress while the node is down');
    expect(confidence).toBe('high');
  });

  it('peer_count dropping to zero flags a reachability problem', () => {
    const { probableCause } = analyzeInvestigation(makeCtx({
      alert: makeAlert({ rule_type: 'peer_count' }),
      metricHistory: makeMetrics([
        { peerCount: 8 }, { peerCount: 3 }, { peerCount: 0 },
      ]),
    }));
    expect(probableCause).toContain('All peers lost');
  });
});

describe('analyzeInvestigation — resource-usage heuristics (#746)', () => {
  it('rising disk usage is high-confidence sustained growth', () => {
    const { probableCause, confidence } = analyzeInvestigation(makeCtx({
      alert: makeAlert({ rule_type: 'disk_usage' }),
      metricHistory: makeMetrics([
        { diskPercent: 80 }, { diskPercent: 84 }, { diskPercent: 88 },
        { diskPercent: 92 }, { diskPercent: 95 }, { diskPercent: 97 },
      ]),
    }));
    expect(probableCause).toContain('Sustained disk growth');
    expect(confidence).toBe('high');
  });

  it('flat cpu usage is reported as transient saturation', () => {
    const { probableCause, confidence } = analyzeInvestigation(makeCtx({
      alert: makeAlert({ rule_type: 'cpu_usage' }),
      metricHistory: makeMetrics([
        { cpuPercent: 91 }, { cpuPercent: 92 }, { cpuPercent: 91 },
        { cpuPercent: 93 }, { cpuPercent: 92 }, { cpuPercent: 91 },
      ]),
    }));
    expect(probableCause).toContain('Transient saturation');
    expect(confidence).toBe('medium');
  });

  it('unknown alert types get the catch-all cause with low confidence', () => {
    const { probableCause, confidence } = analyzeInvestigation(makeCtx({
      alert: makeAlert({ rule_type: 'contract_event' }),
    }));
    expect(probableCause).toContain('No specific heuristic');
    expect(confidence).toBe('low');
  });
});

describe('buildInvestigationReport (#746)', () => {
  it('renders alert header, probable cause, evidence and next steps', () => {
    const ctx = makeCtx({
      metricHistory: makeMetrics([
        { cpuPercent: 60 }, { cpuPercent: 75 }, { cpuPercent: 88 }, { cpuPercent: 97 },
      ]),
      recurrenceCount: 3,
    });
    const analysis = analyzeInvestigation(ctx);
    const report = buildInvestigationReport(ctx, analysis);

    expect(report).toContain('Alert investigation report — alert #101');
    expect(report).toContain('Node offline: mn-east-1');
    expect(report).toContain('mn-east-1');
    expect(report).toContain('confidence: MEDIUM');
    expect(report).toContain('Resource exhaustion');
    expect(report).toContain('Evidence:');
    expect(report).toContain('[recurrence]');
    expect(report).toContain('[metrics]');
    expect(report).toContain('Recommended next steps:');
    // node_offline next steps from recommendedActions
    expect(report).toContain('host/agent liveness');
    expect(report).toContain('#746');
  });

  it('labels non-node-scoped alerts as fleet-scoped', () => {
    const ctx = makeCtx({
      alert: makeAlert({
        rule_type: 'block_divergence',
        node_id: null,
        node_name: null,
        title: 'Block divergence: Fleet (height 81234567)',
      }),
    });
    const report = buildInvestigationReport(ctx, analyzeInvestigation(ctx));
    expect(report).toContain('fleet (not node-scoped)');
  });
});

describe('recommendedActions (#746)', () => {
  it('returns type-specific actions and a generic fallback', () => {
    expect(recommendedActions('sync_stall').join(' ')).toContain('peers');
    expect(recommendedActions('disk_usage').join(' ')).toContain('Prune');
    expect(recommendedActions('something_custom').join(' ')).toContain('alert rule configuration');
    expect(recommendedActions(null).length).toBeGreaterThan(0);
  });
});

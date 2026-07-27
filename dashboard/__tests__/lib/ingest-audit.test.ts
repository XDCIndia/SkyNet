/**
 * Tests for issue #685 — metric-ingest data-quality audit
 * (lib/ingest-audit.ts): the pure detectors (silent nodes, metric gaps,
 * out-of-order arrival, cardinality guard) and the runIngestAudit
 * orchestration (persist findings + deduped alerting + auto-resolve).
 */

import { describe, it, expect } from 'vitest';
import {
  detectSilentNodes,
  detectMetricGaps,
  detectOutOfOrder,
  findingsForNodeSamples,
  detectCardinality,
  auditThresholdsFromEnv,
  runIngestAudit,
  DEFAULT_AUDIT_THRESHOLDS,
  INGEST_AUDIT_RULE_TYPE,
  type MetricSampleRow,
} from '@/lib/ingest-audit';

const NOW = 1_700_000_000_000;
const MIN = 60_000;

// =============================================================================
// Silent nodes
// =============================================================================

describe('detectSilentNodes (#685)', () => {
  const window = 15 * MIN;

  it('flags an active node silent beyond the window', () => {
    const findings = detectSilentNodes(
      [{ nodeId: 'n1', nodeName: 'alpha', isActive: true, lastSeenMs: NOW - 20 * MIN }],
      window,
      NOW
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: 'silent_node', severity: 'warning', nodeId: 'n1' });
  });

  it('escalates to critical beyond 4x the window', () => {
    const findings = detectSilentNodes(
      [{ nodeId: 'n1', nodeName: 'alpha', isActive: true, lastSeenMs: NOW - 61 * MIN }],
      window,
      NOW
    );
    expect(findings[0]?.severity).toBe('critical');
  });

  it('ignores nodes inside the window, inactive nodes and never-reporters', () => {
    const findings = detectSilentNodes(
      [
        { nodeId: 'n1', nodeName: 'fresh', isActive: true, lastSeenMs: NOW - 5 * MIN },
        { nodeId: 'n2', nodeName: 'inactive', isActive: false, lastSeenMs: NOW - 90 * MIN },
        { nodeId: 'n3', nodeName: 'never', isActive: true, lastSeenMs: 0 },
      ],
      window,
      NOW
    );
    expect(findings).toHaveLength(0);
  });
});

// =============================================================================
// Metric gaps
// =============================================================================

describe('detectMetricGaps (#685)', () => {
  const samples = (deltas: number[]): MetricSampleRow[] => {
    let t = NOW;
    return [{ collectedAtMs: t, blockHeight: 1, blockTimeMs: t }].concat(
      deltas.map((d) => {
        t += d;
        return { collectedAtMs: t, blockHeight: 1, blockTimeMs: t };
      })
    );
  };

  it('finds no gaps at the expected cadence', () => {
    expect(detectMetricGaps(samples([10_000, 10_000, 10_000]), 15_000, 12)).toHaveLength(0);
  });

  it('flags intervals beyond expectedMs × multiplier', () => {
    const gaps = detectMetricGaps(samples([10_000, 200_000, 10_000]), 15_000, 12);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.gapMs).toBe(200_000);
  });

  it('respects the multiplier knob', () => {
    // 200s gap is within 15s × 20
    expect(detectMetricGaps(samples([200_000]), 15_000, 20)).toHaveLength(0);
  });
});

// =============================================================================
// Out-of-order arrival
// =============================================================================

describe('detectOutOfOrder (#685)', () => {
  it('counts block-height and block-time regressions separately', () => {
    const report = detectOutOfOrder([
      { collectedAtMs: 1, blockHeight: 100, blockTimeMs: 1000 },
      { collectedAtMs: 2, blockHeight: 101, blockTimeMs: 1002 },
      { collectedAtMs: 3, blockHeight: 99, blockTimeMs: 999 }, // both regress
      { collectedAtMs: 4, blockHeight: 102, blockTimeMs: 1004 },
    ]);
    expect(report).toEqual({ count: 2, heightRegressions: 1, timeRegressions: 1 });
  });

  it('ignores rows with missing values and steady progress', () => {
    const report = detectOutOfOrder([
      { collectedAtMs: 1, blockHeight: null, blockTimeMs: null },
      { collectedAtMs: 2, blockHeight: 100, blockTimeMs: 1000 },
      { collectedAtMs: 3, blockHeight: 101, blockTimeMs: 1002 },
    ]);
    expect(report.count).toBe(0);
  });
});

describe('findingsForNodeSamples (#685)', () => {
  const thresholds = { ...DEFAULT_AUDIT_THRESHOLDS };

  it('combines gap and out-of-order findings for one node', () => {
    const samples: MetricSampleRow[] = [];
    let t = NOW - 30 * MIN;
    // 3 out-of-order regressions, then one large gap
    let h = 100;
    for (let i = 0; i < 6; i++) {
      h += i % 2 === 0 ? 1 : -2; // regressions on odd steps
      samples.push({ collectedAtMs: t, blockHeight: h, blockTimeMs: t });
      t += 10_000;
    }
    t += 400_000; // gap beyond 15s × 12
    samples.push({ collectedAtMs: t, blockHeight: h + 1, blockTimeMs: t });

    const findings = findingsForNodeSamples('n1', 'alpha', samples, thresholds);
    expect(findings.map((f) => f.kind).sort()).toEqual(['metric_gap', 'out_of_order']);
    expect(findings.every((f) => f.nodeId === 'n1' && f.severity === 'warning')).toBe(true);
  });

  it('suppresses out-of-order below the minimum count', () => {
    const samples: MetricSampleRow[] = [
      { collectedAtMs: NOW - 20_000, blockHeight: 100, blockTimeMs: NOW - 20_000 },
      { collectedAtMs: NOW - 10_000, blockHeight: 99, blockTimeMs: NOW - 10_000 },
      { collectedAtMs: NOW, blockHeight: 101, blockTimeMs: NOW },
    ];
    const findings = findingsForNodeSamples('n1', 'alpha', samples, thresholds);
    expect(findings.find((f) => f.kind === 'out_of_order')).toBeUndefined();
  });
});

// =============================================================================
// Cardinality guard
// =============================================================================

describe('detectCardinality (#685)', () => {
  it('escalates info → warning → critical as usage approaches the cap', () => {
    expect(detectCardinality([{ label: 'node_names', distinctCount: 400, cap: 1000 }])).toHaveLength(0);
    expect(
      detectCardinality([{ label: 'node_names', distinctCount: 500, cap: 1000 }])[0]?.severity
    ).toBe('info');
    expect(
      detectCardinality([{ label: 'node_names', distinctCount: 800, cap: 1000 }])[0]?.severity
    ).toBe('warning');
    expect(
      detectCardinality([{ label: 'node_names', distinctCount: 1000, cap: 1000 }])[0]?.severity
    ).toBe('critical');
  });

  it('skips snapshots with a non-positive cap', () => {
    expect(detectCardinality([{ label: 'node_names', distinctCount: 99999, cap: 0 }])).toHaveLength(0);
  });
});

describe('auditThresholdsFromEnv (#685)', () => {
  it('uses defaults and honors overrides', () => {
    expect(auditThresholdsFromEnv({} as unknown as NodeJS.ProcessEnv)).toEqual(DEFAULT_AUDIT_THRESHOLDS);
    const t = auditThresholdsFromEnv({
      INGEST_AUDIT_SILENT_WINDOW_MS: '60000',
      INGEST_AUDIT_MAX_NODE_NAMES: '100',
    } as unknown as NodeJS.ProcessEnv);
    expect(t.silentWindowMs).toBe(60_000);
    expect(t.nodeNameCap).toBe(100);
    expect(t.gapExpectedMs).toBe(DEFAULT_AUDIT_THRESHOLDS.gapExpectedMs);
  });
});

// =============================================================================
// runIngestAudit orchestration
// =============================================================================

interface MockCall {
  text: string;
  params?: unknown[];
}

function makeQueryFn(opts: {
  nodes?: unknown[];
  metrics?: unknown[];
  cardinality?: { node_names: number; client_versions: number };
  existingAlert?: boolean;
  failFindingsInsert?: boolean;
}) {
  const calls: MockCall[] = [];
  const queryFn = async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    if (text.includes('COUNT(DISTINCT name)')) {
      return { rows: [opts.cardinality ?? { node_names: 10, client_versions: 3 }] };
    }
    if (text.includes('FROM skynet.node_metrics')) return { rows: opts.metrics ?? [] };
    if (text.includes('FROM skynet.nodes')) return { rows: opts.nodes ?? [] };
    if (text.includes('INSERT INTO skynet.ingest_audit_findings')) {
      if (opts.failFindingsInsert) {
        throw Object.assign(new Error('relation "skynet.ingest_audit_findings" does not exist'), { code: '42P01' });
      }
      return { rows: [] };
    }
    if (text.includes('SELECT id FROM skynet.alerts')) {
      return { rows: opts.existingAlert ? [{ id: 7 }] : [] };
    }
    if (text.includes('INSERT INTO skynet.alerts')) return { rows: [{ id: 1 }], rowCount: 1 };
    if (text.includes('UPDATE skynet.alerts')) return { rows: [], rowCount: 1 };
    throw new Error(`unexpected SQL: ${text}`);
  };
  return { calls, queryFn };
}

describe('runIngestAudit (#685)', () => {
  it('detects a silent node, persists the finding and fires a deduped alert', async () => {
    const { calls, queryFn } = makeQueryFn({
      nodes: [
        { node_id: 'n1', node_name: 'alpha', is_active: true, last_seen_ms: NOW - 61 * MIN },
      ],
    });

    const result = await runIngestAudit(queryFn, { nowMs: NOW });

    expect(result.findings.map((f) => f.kind)).toEqual(['silent_node']);
    expect(result.persisted).toBe(true);
    expect(result.alertsFired).toBe(1);

    const alertInsert = calls.find((c) => c.text.includes('INSERT INTO skynet.alerts'));
    expect(alertInsert?.params?.[2]).toBe(INGEST_AUDIT_RULE_TYPE);
    expect(alertInsert?.params?.[3]).toBe('critical'); // 61min silent > 4× 15min default window
    expect(alertInsert?.params?.[6]).toBe(`${INGEST_AUDIT_RULE_TYPE}-silent_node-n1`);

    // auto-resolve sweep carries the live fingerprints
    const resolve = calls.find((c) => c.text.includes('UPDATE skynet.alerts'));
    expect(resolve?.params?.[0]).toBe(INGEST_AUDIT_RULE_TYPE);
    expect(resolve?.params?.[1]).toEqual([`${INGEST_AUDIT_RULE_TYPE}-silent_node-n1`]);
  });

  it('does not re-fire an alert that is already active', async () => {
    const { calls, queryFn } = makeQueryFn({
      nodes: [
        { node_id: 'n1', node_name: 'alpha', is_active: true, last_seen_ms: NOW - 60 * MIN },
      ],
      existingAlert: true,
    });

    const result = await runIngestAudit(queryFn, { nowMs: NOW });
    expect(result.alertsFired).toBe(0);
    expect(calls.some((c) => c.text.includes('INSERT INTO skynet.alerts'))).toBe(false);
  });

  it('detects gaps and out-of-order arrival from node_metrics samples', async () => {
    const base = NOW - 30 * MIN;
    const metrics = [
      { node_id: 'n1', node_name: 'alpha', collected_at_ms: base, block_height: 100, block_time: base / 1000 },
      { node_id: 'n1', node_name: 'alpha', collected_at_ms: base + 10_000, block_height: 99, block_time: (base + 10_000) / 1000 },
      { node_id: 'n1', node_name: 'alpha', collected_at_ms: base + 20_000, block_height: 98, block_time: (base + 20_000) / 1000 },
      { node_id: 'n1', node_name: 'alpha', collected_at_ms: base + 30_000, block_height: 97, block_time: (base + 30_000) / 1000 },
      // 400s gap
      { node_id: 'n1', node_name: 'alpha', collected_at_ms: base + 430_000, block_height: 101, block_time: (base + 430_000) / 1000 },
    ];
    const { queryFn } = makeQueryFn({ nodes: [], metrics });

    const result = await runIngestAudit(queryFn, { nowMs: NOW });
    expect(result.findings.map((f) => f.kind).sort()).toEqual(['metric_gap', 'out_of_order']);
    expect(result.alertsFired).toBe(2);
  });

  it('flags cardinality growth against the caps', async () => {
    const { queryFn } = makeQueryFn({
      nodes: [],
      cardinality: { node_names: 4500, client_versions: 10 },
    });
    const result = await runIngestAudit(queryFn, { nowMs: NOW });
    const card = result.findings.find((f) => f.kind === 'cardinality');
    expect(card).toBeDefined();
    expect(card?.severity).toBe('warning'); // 90% of the 5000 default cap
    expect(card?.nodeId).toBeUndefined();
  });

  it('degrades gracefully when migration 190 is missing (persisted:false, alerts still fire)', async () => {
    const { queryFn } = makeQueryFn({
      nodes: [
        { node_id: 'n1', node_name: 'alpha', is_active: true, last_seen_ms: NOW - 60 * MIN },
      ],
      failFindingsInsert: true,
    });

    const result = await runIngestAudit(queryFn, { nowMs: NOW });
    expect(result.persisted).toBe(false);
    expect(result.alertsFired).toBe(1);
  });
});

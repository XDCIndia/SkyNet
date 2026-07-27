/**
 * Issue #730 — unit tests for the config-drift lib: signature/severity/diff
 * helpers plus recordConfigDrift persistence + alert behaviour against a
 * scripted queryFn.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  configDriftSchema,
  driftSignature,
  maxSeverity,
  humanReadableDiff,
  recordConfigDrift,
  CONFIG_DRIFT_RULE_TYPE,
  type ConfigDriftPayload,
  type DriftItem,
} from '@/lib/config-drift';

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';

function payload(items: DriftItem[], ok = items.length === 0): ConfigDriftPayload {
  return {
    checked_at: '2026-07-26T12:00:00Z',
    baseline_version: 1,
    role: 'masternode',
    ok,
    items,
  };
}

const DRIFTED_ITEMS: DriftItem[] = [
  { field: 'chain_config_hash', expected: '0xabc', actual: '0xdef', severity: 'critical' },
  { field: 'gcmode', expected: 'full', actual: 'archive', severity: 'warning' },
  { field: 'flags.verbosity', expected: '3', actual: '5', severity: 'info' },
];

describe('configDriftSchema', () => {
  it('accepts a well-formed report', () => {
    const parsed = configDriftSchema.safeParse(payload(DRIFTED_ITEMS));
    expect(parsed.success).toBe(true);
  });

  it('rejects an unknown severity and a bad timestamp', () => {
    expect(
      configDriftSchema.safeParse(
        payload([{ field: 'gcmode', expected: 'full', actual: 'archive', severity: 'fatal' as any }])
      ).success
    ).toBe(false);
    expect(configDriftSchema.safeParse({ ...payload([]), checked_at: 'yesterday' }).success).toBe(false);
  });
});

describe('driftSignature', () => {
  it('is independent of item order', () => {
    const a = driftSignature(DRIFTED_ITEMS);
    const b = driftSignature([...DRIFTED_ITEMS].reverse());
    expect(a).toBe(b);
  });

  it('changes when any expected/actual value changes', () => {
    const a = driftSignature(DRIFTED_ITEMS);
    const b = driftSignature([
      { field: 'gcmode', expected: 'full', actual: 'archive', severity: 'warning' },
    ]);
    expect(a).not.toBe(b);
  });
});

describe('maxSeverity', () => {
  it('critical outranks warning and info', () => {
    expect(maxSeverity(DRIFTED_ITEMS)).toBe('critical');
  });

  it('warning outranks info', () => {
    expect(
      maxSeverity([
        { field: 'flags.x', expected: '1', actual: '2', severity: 'info' },
        { field: 'gcmode', expected: 'full', actual: 'archive', severity: 'warning' },
      ])
    ).toBe('warning');
  });

  it('cosmetic-only drift is info', () => {
    expect(maxSeverity([{ field: 'flags.x', expected: '1', actual: '2', severity: 'info' }])).toBe('info');
  });
});

describe('humanReadableDiff', () => {
  it('lists worst severity first with expected vs actual', () => {
    const diff = humanReadableDiff(DRIFTED_ITEMS);
    const lines = diff.split('\n');
    expect(lines[0]).toContain('chain_config_hash');
    expect(lines[0]).toContain('expected "0xabc", got "0xdef"');
    expect(lines[0]).toContain('critical');
    expect(diff).toContain('gcmode');
    expect(diff).toContain('flags.verbosity');
  });
});

interface MockCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  queryFn: any;
  upserts: unknown[][];
  historyInserts: unknown[][];
  alertInserts: unknown[][];
  alertResolves: unknown[][];
}

function makeCtx(opts: { prevItems?: DriftItem[] | null; activeFingerprint?: boolean } = {}): MockCtx {
  const upserts: unknown[][] = [];
  const historyInserts: unknown[][] = [];
  const alertInserts: unknown[][] = [];
  const alertResolves: unknown[][] = [];

  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT items FROM skynet.node_config_drift')) {
      return {
        rows: opts.prevItems != null ? [{ items: opts.prevItems }] : [],
        rowCount: opts.prevItems != null ? 1 : 0,
      };
    }
    if (sql.includes('INSERT INTO skynet.node_config_drift') && sql.includes('ON CONFLICT')) {
      upserts.push(params);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO skynet.node_config_drift_history')) {
      historyInserts.push(params);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT id FROM skynet.alerts')) {
      return { rows: opts.activeFingerprint ? [{ id: 9 }] : [], rowCount: opts.activeFingerprint ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO skynet.alerts')) {
      alertInserts.push(params);
      return { rows: [{ id: 9 }], rowCount: 1 };
    }
    if (sql.includes('UPDATE skynet.alerts')) {
      alertResolves.push(params);
      return { rows: [], rowCount: 2 };
    }
    throw new Error(`unexpected query: ${sql}`);
  });

  return { queryFn, upserts, historyInserts, alertInserts, alertResolves };
}

describe('recordConfigDrift', () => {
  it('upserts the latest status and writes a history row on first report', async () => {
    const ctx = makeCtx();
    const res = await recordConfigDrift(ctx.queryFn, NODE_ID, 'node-1', payload([]));

    expect(ctx.upserts).toHaveLength(1);
    expect(ctx.upserts[0]![0]).toBe(NODE_ID);
    expect(ctx.upserts[0]![3]).toBe(true); // ok
    expect(ctx.historyInserts).toHaveLength(1); // no previous row → signature changed
    expect(res.changed).toBe(true);
  });

  it('passes silently when the node keeps matching its baseline', async () => {
    const ctx = makeCtx({ prevItems: [] });
    const res = await recordConfigDrift(ctx.queryFn, NODE_ID, 'node-1', payload([]));

    expect(res.changed).toBe(false);
    expect(res.alerted).toBe(false);
    expect(ctx.historyInserts).toHaveLength(0);
    expect(ctx.alertInserts).toHaveLength(0);
    // matching baseline resolves any open drift alerts (none open here, but
    // the resolve path runs)
    expect(ctx.alertResolves).toHaveLength(1);
  });

  it('fires a critical alert with the human-readable diff when drifted', async () => {
    const ctx = makeCtx({ prevItems: [] });
    const res = await recordConfigDrift(ctx.queryFn, NODE_ID, 'node-1', payload(DRIFTED_ITEMS));

    expect(res.alerted).toBe(true);
    expect(ctx.alertInserts).toHaveLength(1);
    const [nodeId, nodeName, ruleType, severity, title, message, fingerprint] = ctx.alertInserts[0]!;
    expect(nodeId).toBe(NODE_ID);
    expect(nodeName).toBe('node-1');
    expect(ruleType).toBe(CONFIG_DRIFT_RULE_TYPE);
    expect(severity).toBe('critical'); // chain config hash mismatch
    expect(String(title)).toContain('node-1');
    expect(String(message)).toContain('chain_config_hash: expected "0xabc", got "0xdef"');
    expect(String(message)).toContain('gcmode: expected "full", got "archive"');
    expect(String(fingerprint)).toContain(CONFIG_DRIFT_RULE_TYPE);
    expect(String(fingerprint)).toContain(NODE_ID);
  });

  it('warning drift is distinguishable from critical chain-hash drift', async () => {
    const ctx = makeCtx();
    await recordConfigDrift(ctx.queryFn, NODE_ID, 'node-1', payload([
      { field: 'gcmode', expected: 'full', actual: 'archive', severity: 'warning' },
    ]));
    expect(ctx.alertInserts[0]![3]).toBe('warning');
  });

  it('dedupes repeated reports of the same drift', async () => {
    const ctx = makeCtx({ prevItems: DRIFTED_ITEMS, activeFingerprint: true });
    const res = await recordConfigDrift(ctx.queryFn, NODE_ID, 'node-1', payload(DRIFTED_ITEMS));

    expect(res.changed).toBe(false);
    expect(res.alerted).toBe(false);
    expect(ctx.alertInserts).toHaveLength(0);
    expect(ctx.historyInserts).toHaveLength(0);
  });

  it('auto-resolves open alerts when the node returns to baseline', async () => {
    const ctx = makeCtx({ prevItems: DRIFTED_ITEMS });
    const res = await recordConfigDrift(ctx.queryFn, NODE_ID, 'node-1', payload([]));

    expect(res.changed).toBe(true);
    expect(res.resolved).toBe(2);
    expect(ctx.alertResolves).toHaveLength(1);
    expect(ctx.alertResolves[0]).toEqual([CONFIG_DRIFT_RULE_TYPE, NODE_ID]);
    expect(ctx.alertInserts).toHaveLength(0);
    // returning to baseline is a status change worth a history row
    expect(ctx.historyInserts).toHaveLength(1);
  });
});

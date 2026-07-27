import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  executeRelayerWorkflow,
  isInWorkflowCooldown,
  rowToWorkflow,
  severityRank,
  tryTriggerRelayerWorkflows,
  workflowMatchesAlert,
  type RelayerWorkflow,
} from '@/lib/relayer-workflows';
import { signWebhookPayload, WEBHOOK_SIGNATURE_HEADER } from '@/lib/webhook-queue';

const TARGET = `0x${'a'.repeat(40)}`;
const ACTOR = `0x${'b'.repeat(40)}`;
const VICTIM = `0x${'c'.repeat(40)}`;
const MAINNET_RPC = 'https://rpc.xdc.example';
const RELAYER_URL = 'https://relayer.internal.example/submit';
const SECRET = 'test-relayer-secret';

function workflowRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    name: 'Pause bridge on invariant breach',
    enabled: true,
    trigger_rule_types: [] as string[],
    min_severity: 'critical',
    action: 'pause',
    chain_id: 50,
    target_address: TARGET,
    actor_address: ACTOR,
    param_address: null,
    param_role: null,
    mode: 'dry_run',
    relayer_url: null,
    cooldown_minutes: 60,
    notes: null,
    last_triggered_at: null,
    trigger_count: 0,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

/**
 * Stateful fake for the four queries the module runs: load workflow(s),
 * insert execution, update execution, touch workflow bookkeeping.
 */
function makeQueryFn(opts: {
  workflowRows?: any[];
  throwOn?: RegExp;
  failInsert?: boolean;
} = {}) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const fn = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    if (opts.throwOn && opts.throwOn.test(sql)) {
      throw new Error(`relation "skynet.relayer_workflows" does not exist`);
    }
    if (/FROM skynet\.relayer_workflows/.test(sql)) {
      return { rows: opts.workflowRows ?? [] };
    }
    if (/INSERT INTO skynet\.relayer_workflow_executions/.test(sql)) {
      if (opts.failInsert) throw new Error('db down');
      return { rows: [{ id: 42 }] };
    }
    return { rows: [] };
  });
  return { fn, calls };
}

function rpcFetchOk(): typeof fetch {
  return vi.fn(async () =>
    new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' }), { status: 200 })
  ) as unknown as typeof fetch;
}

const dryRunDeps = () => ({
  rpcUrlForChain: (chainId: number) => (chainId === 50 ? MAINNET_RPC : null),
  fetchImpl: rpcFetchOk(),
});

// ─── Pure helpers ────────────────────────────────────────────────────────────

describe('severityRank / workflowMatchesAlert (#707)', () => {
  it('ranks info < warning < critical, unknown lowest', () => {
    expect(severityRank('info')).toBeLessThan(severityRank('warning'));
    expect(severityRank('warning')).toBeLessThan(severityRank('critical'));
    expect(severityRank('bogus')).toBe(0);
  });

  it('matches when severity meets the threshold and rule types are empty (all)', () => {
    const wf = { triggerRuleTypes: [], minSeverity: 'warning' as const };
    expect(workflowMatchesAlert(wf, { ruleType: 'node_offline', severity: 'warning' })).toBe(true);
    expect(workflowMatchesAlert(wf, { ruleType: 'node_offline', severity: 'critical' })).toBe(true);
  });

  it('rejects alerts below the minimum severity', () => {
    const wf = { triggerRuleTypes: [], minSeverity: 'critical' as const };
    expect(workflowMatchesAlert(wf, { ruleType: 'node_offline', severity: 'warning' })).toBe(false);
  });

  it('filters by rule type when the list is non-empty', () => {
    const wf = { triggerRuleTypes: ['bridge_invariant'], minSeverity: 'info' as const };
    expect(workflowMatchesAlert(wf, { ruleType: 'bridge_invariant', severity: 'info' })).toBe(true);
    expect(workflowMatchesAlert(wf, { ruleType: 'peer_count', severity: 'critical' })).toBe(false);
  });
});

describe('isInWorkflowCooldown (#707)', () => {
  it('is false with no previous trigger', () => {
    expect(isInWorkflowCooldown({ lastTriggeredAt: null, cooldownMinutes: 60 })).toBe(false);
  });

  it('is true inside the window and false after it', () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const recent = { lastTriggeredAt: '2026-01-01T11:30:00Z', cooldownMinutes: 60 };
    const stale = { lastTriggeredAt: '2026-01-01T10:00:00Z', cooldownMinutes: 60 };
    expect(isInWorkflowCooldown(recent, now)).toBe(true);
    expect(isInWorkflowCooldown(stale, now)).toBe(false);
  });
});

describe('rowToWorkflow (#707)', () => {
  it('maps and normalizes the row', () => {
    const wf = rowToWorkflow(workflowRow({ target_address: TARGET.toUpperCase().replace('0X', '0x') }));
    expect(wf.id).toBe(7);
    expect(wf.targetAddress).toBe(TARGET);
    expect(wf.triggerRuleTypes).toEqual([]);
    expect(wf.mode).toBe('dry_run');
    expect(wf.enabled).toBe(true);
  });
});

// ─── executeRelayerWorkflow ──────────────────────────────────────────────────

describe('executeRelayerWorkflow (#707)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports a missing migration without throwing', async () => {
    const { fn } = makeQueryFn({ throwOn: /relayer_workflows/ });
    const res = await executeRelayerWorkflow(7, { triggerSource: 'manual' }, { queryFn: fn });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Migration 179/);
  });

  it('reports an unknown workflow', async () => {
    const { fn } = makeQueryFn({ workflowRows: [] });
    const res = await executeRelayerWorkflow(7, { triggerSource: 'manual' }, { queryFn: fn });
    expect(res).toEqual({ ok: false, error: 'Workflow not found' });
  });

  it('dry-run: simulates via eth_call and records the outcome', async () => {
    const { fn, calls } = makeQueryFn({ workflowRows: [workflowRow()] });
    const res = await executeRelayerWorkflow(
      7,
      { triggerSource: 'alert', alertId: 99 },
      { queryFn: fn, ...dryRunDeps() }
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('simulated');
    expect(res.executionId).toBe(42);

    const update = calls.find((c) => /UPDATE skynet\.relayer_workflow_executions/.test(c.sql));
    expect(update?.params?.[1]).toBe('simulated');
    // Bookkeeping: cooldown anchor + trigger count.
    expect(calls.some((c) => /trigger_count = trigger_count \+ 1/.test(c.sql))).toBe(true);
    // Alert id is stored on the audit row.
    const insert = calls.find((c) => /INSERT INTO skynet\.relayer_workflow_executions/.test(c.sql));
    expect(insert?.params?.[1]).toBe(99);
    expect(insert?.params?.[2]).toBe('alert');
  });

  it('dry-run: records a decoded revert reason when the simulation reverts', async () => {
    const reason = 'Pausable: already paused';
    const bytes = new TextEncoder().encode(reason);
    const dataHex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
    const word = (h: string) => h.padStart(64, '0');
    const revertData = `0x08c379a0${word('20')}${word(bytes.length.toString(16))}${dataHex.padEnd(64, '0')}`;
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'execution reverted', data: revertData } }),
        { status: 200 }
      )
    ) as unknown as typeof fetch;

    const { fn, calls } = makeQueryFn({ workflowRows: [workflowRow()] });
    const res = await executeRelayerWorkflow(
      7,
      { triggerSource: 'manual' },
      { queryFn: fn, rpcUrlForChain: () => MAINNET_RPC, fetchImpl }
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('reverted');
    expect(res.revertReason).toBe(reason);
    const update = calls.find((c) => /UPDATE skynet\.relayer_workflow_executions/.test(c.sql));
    expect(update?.params?.[1]).toBe('reverted');
  });

  it('dry-run: fails when no RPC is configured for the chain', async () => {
    const { fn } = makeQueryFn({ workflowRows: [workflowRow({ chain_id: 999 })] });
    const res = await executeRelayerWorkflow(
      7,
      { triggerSource: 'manual' },
      { queryFn: fn, rpcUrlForChain: () => null, fetchImpl: rpcFetchOk() }
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.error).toMatch(/no RPC configured for chain 999/);
  });

  it('records a failed execution for a hand-edited invalid definition', async () => {
    const { fn, calls } = makeQueryFn({
      workflowRows: [workflowRow({ action: 'blacklist', param_address: null })],
    });
    const res = await executeRelayerWorkflow(7, { triggerSource: 'manual' }, { queryFn: fn, ...dryRunDeps() });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.error).toMatch(/invalid workflow definition/);
    const insert = calls.find((c) => /INSERT INTO skynet\.relayer_workflow_executions/.test(c.sql));
    expect(insert?.params?.[8]).toBe('failed');
  });

  it('executes nothing when the audit row cannot be written', async () => {
    const fetchImpl = rpcFetchOk();
    const { fn } = makeQueryFn({ workflowRows: [workflowRow()], failInsert: true });
    const res = await executeRelayerWorkflow(
      7,
      { triggerSource: 'manual' },
      { queryFn: fn, ...dryRunDeps(), fetchImpl }
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/audit row/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('live: dispatches an HMAC-signed request and records the tx hash', async () => {
    const txHash = `0x${'ab'.repeat(32)}`;
    let seenBody = '';
    let seenSignature: string | null = null;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      seenBody = String(init?.body);
      seenSignature = new Headers(init?.headers).get(WEBHOOK_SIGNATURE_HEADER);
      return new Response(JSON.stringify({ tx_hash: txHash }), { status: 200 });
    }) as unknown as typeof fetch;

    const { fn, calls } = makeQueryFn({
      workflowRows: [workflowRow({ mode: 'live', relayer_url: RELAYER_URL })],
    });
    const res = await executeRelayerWorkflow(
      7,
      { triggerSource: 'alert', alertId: 5 },
      { queryFn: fn, fetchImpl, signingSecret: SECRET }
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe('dispatched');
    expect(res.txHash).toBe(txHash);
    expect(seenSignature).toBe(signWebhookPayload(seenBody, SECRET));
    const payload = JSON.parse(seenBody);
    expect(payload).toMatchObject({
      type: 'skynet.relayer_workflow',
      execution_id: 42,
      workflow_id: 7,
      alert_id: 5,
      chain_id: 50,
      action: 'pause',
      target: TARGET,
      from: ACTOR,
      data: '0x8456cb59',
    });
    const update = calls.find((c) => /UPDATE skynet\.relayer_workflow_executions/.test(c.sql));
    expect(update?.params?.[1]).toBe('dispatched');
    expect(update?.params?.[4]).toBe(txHash);
  });

  it('live: fails closed without a signing secret', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const { fn } = makeQueryFn({
      workflowRows: [workflowRow({ mode: 'live', relayer_url: RELAYER_URL })],
    });
    const res = await executeRelayerWorkflow(
      7,
      { triggerSource: 'manual' },
      { queryFn: fn, fetchImpl, signingSecret: null }
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.error).toMatch(/RELAYER_SIGNING_SECRET/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('live: records relayer HTTP failures', async () => {
    const fetchImpl = vi.fn(async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
    const { fn } = makeQueryFn({
      workflowRows: [workflowRow({ mode: 'live', relayer_url: RELAYER_URL })],
    });
    const res = await executeRelayerWorkflow(
      7,
      { triggerSource: 'manual' },
      { queryFn: fn, fetchImpl, signingSecret: SECRET }
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.error).toMatch(/HTTP 500/);
  });
});

// ─── tryTriggerRelayerWorkflows ─────────────────────────────────────────────

describe('tryTriggerRelayerWorkflows (#707)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const alert = { alertId: 99, ruleType: 'bridge_invariant', severity: 'critical' };

  it('executes matching enabled workflows and skips the rest', async () => {
    const matching = workflowRow({ id: 1, trigger_rule_types: ['bridge_invariant'], min_severity: 'warning' });
    const wrongType = workflowRow({ id: 2, trigger_rule_types: ['peer_count'] });
    const tooLowSeverity = workflowRow({ id: 3 });
    const { fn } = makeQueryFn({ workflowRows: [matching, wrongType, tooLowSeverity] });

    await tryTriggerRelayerWorkflows(
      { ...alert, severity: 'warning' },
      { queryFn: fn, ...dryRunDeps() }
    );

    // Only workflow 1 matches (2: wrong type, 3: warning < critical).
    const inserts = fn.mock.calls.filter((c) =>
      /INSERT INTO skynet\.relayer_workflow_executions/.test(String(c[0]))
    );
    expect(inserts).toHaveLength(1);
    expect(inserts[0]![1]?.[0]).toBe(1);
  });

  it('skips workflows inside their cooldown window', async () => {
    const coolingDown = workflowRow({
      id: 1,
      last_triggered_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      cooldown_minutes: 60,
    });
    const { fn } = makeQueryFn({ workflowRows: [coolingDown] });
    await tryTriggerRelayerWorkflows(alert, { queryFn: fn, ...dryRunDeps() });
    const inserts = fn.mock.calls.filter((c) =>
      /INSERT INTO skynet\.relayer_workflow_executions/.test(String(c[0]))
    );
    expect(inserts).toHaveLength(0);
  });

  it('swallows a missing migration silently', async () => {
    const { fn } = makeQueryFn({ throwOn: /relayer_workflows/ });
    await expect(
      tryTriggerRelayerWorkflows(alert, { queryFn: fn })
    ).resolves.toBeUndefined();
  });

  it('never throws on arbitrary database errors', async () => {
    const fn = vi.fn(async () => {
      throw new Error('connection reset');
    });
    await expect(
      tryTriggerRelayerWorkflows(alert, { queryFn: fn })
    ).resolves.toBeUndefined();
  });

  it('one failing workflow does not block the others', async () => {
    const broken = workflowRow({ id: 1, action: 'blacklist', param_address: null });
    const fine = workflowRow({ id: 2 });
    const { fn } = makeQueryFn({ workflowRows: [broken, fine] });
    await tryTriggerRelayerWorkflows(alert, { queryFn: fn, ...dryRunDeps() });
    const touches = fn.mock.calls.filter((c) =>
      /trigger_count = trigger_count \+ 1/.test(String(c[0]))
    );
    expect(touches).toHaveLength(2);
  });
});

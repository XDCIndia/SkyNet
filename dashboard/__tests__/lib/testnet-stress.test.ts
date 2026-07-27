/**
 * Unit tests for the testnet spammer / stress campaign / chaos drill core
 * (#756, dashboard/lib/testnet-stress.ts).
 *
 * Everything runs against injected fetch/clock/sleep doubles — no live
 * endpoint, no real waiting.
 */
import { describe, it, expect } from 'vitest';
import {
  SPAM_SPEC_VERSION,
  CAMPAIGN_SPEC_VERSION,
  DRILL_SPEC_VERSION,
  XDC_MAINNET_CHAIN_ID,
  XDC_APOTHEM_CHAIN_ID,
  parseSpamScenario,
  buildSpamPlan,
  runSpamScenario,
  parseStressCampaign,
  campaignDurationSec,
  nextCampaignStart,
  campaignStartsBetween,
  phaseToSpamScenario,
  runStressCampaign,
  parseChaosDrill,
  runChaosDrill,
  type SpamScenario,
  type StressCampaign,
  type ChaosDrill,
  type FaultController,
} from '@/lib/testnet-stress';

// ─────────────────────────────────────────────────────────────
// Fixtures / doubles
// ─────────────────────────────────────────────────────────────

const PAYLOADS = ['0xaaaa', '0xbbbb', '0xcccc'];
const TX_HASH = '0x' + 'ab'.repeat(32);

function spamDoc(overrides: Record<string, unknown> = {}): unknown {
  return {
    specVersion: SPAM_SPEC_VERSION,
    scenarioId: 'self-transfer',
    version: 1,
    seed: 'test-seed',
    txCount: 10,
    targetTps: 20,
    concurrency: 4,
    timeoutMs: 5000,
    payloads: PAYLOADS,
    ...overrides,
  };
}

function spamScenario(overrides: Partial<SpamScenario> = {}): SpamScenario {
  const parsed = parseSpamScenario(spamDoc());
  if (!parsed.scenario) throw new Error('fixture scenario must parse');
  return { ...parsed.scenario, ...overrides };
}

/** JSON-RPC fetch double routing on the request method. */
function rpcFetch(handlers: Record<string, (params: unknown[]) => unknown>): typeof fetch {
  return (async (_url: any, init?: any) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    const handler = handlers[body.method];
    if (!handler) throw new Error(`unexpected method ${body.method}`);
    const out = handler(body.params ?? []);
    return {
      ok: true,
      json: async () => (out instanceof Error ? { jsonrpc: '2.0', id: 1, error: { message: out.message } } : { jsonrpc: '2.0', id: 1, result: out }),
    } as Response;
  }) as typeof fetch;
}

const apothemFetch = (sendHandler?: (params: unknown[]) => unknown) =>
  rpcFetch({
    eth_chainId: () => '0x' + XDC_APOTHEM_CHAIN_ID.toString(16),
    eth_sendRawTransaction: sendHandler ?? (() => TX_HASH),
    eth_blockNumber: () => '0x10',
  });

/** Fake clock: time only advances via the injected sleep. */
function fakeClock(start = 0) {
  let t = start;
  return {
    nowFn: () => t,
    dateFn: () => new Date(t),
    sleepFn: async (ms: number) => {
      t += ms;
    },
  };
}

// ─────────────────────────────────────────────────────────────
// Spam scenarios
// ─────────────────────────────────────────────────────────────

describe('parseSpamScenario', () => {
  it('parses a valid scenario', () => {
    const parsed = parseSpamScenario(spamDoc({ allowedChainIds: [XDC_APOTHEM_CHAIN_ID] }));
    expect(parsed.valid).toBe(true);
    expect(parsed.scenario?.allowedChainIds).toEqual([XDC_APOTHEM_CHAIN_ID]);
  });

  it('rejects a wrong specVersion', () => {
    const parsed = parseSpamScenario(spamDoc({ specVersion: 'spam-scenario/v2' }));
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join('\n')).toContain('specVersion');
  });

  it('rejects declaring the XDC mainnet chain id in allowedChainIds', () => {
    const parsed = parseSpamScenario(spamDoc({ allowedChainIds: [XDC_APOTHEM_CHAIN_ID, XDC_MAINNET_CHAIN_ID] }));
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join('\n')).toContain('mainnet');
  });

  it('rejects non-hex payloads', () => {
    const parsed = parseSpamScenario(spamDoc({ payloads: ['0xaaaa', 'not-a-tx'] }));
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join('\n')).toContain('payloads[1]');
  });

  it('rejects out-of-range guardrail values', () => {
    expect(parseSpamScenario(spamDoc({ txCount: 0 })).valid).toBe(false);
    expect(parseSpamScenario(spamDoc({ targetTps: -1 })).valid).toBe(false);
    expect(parseSpamScenario(spamDoc({ concurrency: 10_000 })).valid).toBe(false);
  });
});

describe('buildSpamPlan', () => {
  it('is deterministic for the same scenario', () => {
    const scenario = spamScenario();
    expect(buildSpamPlan(scenario)).toEqual(buildSpamPlan(scenario));
  });

  it('paces sends evenly at the target TPS', () => {
    const plan = buildSpamPlan(spamScenario({ txCount: 5, targetTps: 20 }));
    expect(plan.map((p) => p.dueMs)).toEqual([0, 50, 100, 150, 200]);
  });

  it('only picks payloads from the scenario', () => {
    const plan = buildSpamPlan(spamScenario({ txCount: 50 }));
    for (const entry of plan) expect(PAYLOADS).toContain(entry.payload);
  });

  it('changes when the seed changes', () => {
    const a = buildSpamPlan(spamScenario({ txCount: 50, seed: 'seed-a' })).map((p) => p.payload);
    const b = buildSpamPlan(spamScenario({ txCount: 50, seed: 'seed-b' })).map((p) => p.payload);
    expect(a).not.toEqual(b);
  });
});

describe('runSpamScenario chain guard', () => {
  it('refuses to run against XDC mainnet (chainId 50)', async () => {
    const fetchImpl = rpcFetch({ eth_chainId: () => '0x' + XDC_MAINNET_CHAIN_ID.toString(16) });
    await expect(
      runSpamScenario({ scenario: spamScenario(), endpointUrl: 'http://localhost:8545', fetchImpl })
    ).rejects.toThrow(/mainnet/);
  });

  it('refuses to run when the chain id cannot be determined', async () => {
    const fetchImpl = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    await expect(
      runSpamScenario({ scenario: spamScenario(), endpointUrl: 'http://localhost:8545', fetchImpl })
    ).rejects.toThrow(/chain guard/);
  });

  it('refuses chains outside the scenario allowedChainIds pin', async () => {
    await expect(
      runSpamScenario({
        scenario: spamScenario({ allowedChainIds: [8888] }),
        endpointUrl: 'http://localhost:8545',
        fetchImpl: apothemFetch(),
      })
    ).rejects.toThrow(/allowedChainIds/);
  });

  it('refuses to run without payloads', async () => {
    await expect(
      runSpamScenario({
        scenario: spamScenario({ payloads: [] }),
        endpointUrl: 'http://localhost:8545',
        fetchImpl: apothemFetch(),
      })
    ).rejects.toThrow(/payloads/);
  });
});

describe('runSpamScenario execution', () => {
  it('sends every planned tx and reports aggregates', async () => {
    const sent: string[] = [];
    const fetchImpl = apothemFetch((params) => {
      sent.push(String(params[0]));
      return TX_HASH;
    });
    const result = await runSpamScenario({
      scenario: spamScenario({ txCount: 8, targetTps: 100 }),
      endpointUrl: 'http://localhost:8545',
      fetchImpl,
      ...fakeClock(),
    });
    expect(result.chainId).toBe(XDC_APOTHEM_CHAIN_ID);
    expect(result.okCount).toBe(8);
    expect(result.errorCount).toBe(0);
    expect(result.errorRatePct).toBe(0);
    expect(result.achievedTps).toBeGreaterThan(0);
    expect(result.topErrors).toEqual([]);
    expect(sent).toHaveLength(8);
    for (const raw of sent) expect(PAYLOADS).toContain(raw);
  });

  it('counts RPC errors and keeps the top 5 by frequency', async () => {
    const fetchImpl = apothemFetch((params) => {
      return String(params[0]) === '0xaaaa' ? new Error('nonce too low') : TX_HASH;
    });
    const result = await runSpamScenario({
      scenario: spamScenario({ txCount: 9 }),
      endpointUrl: 'http://localhost:8545',
      fetchImpl,
      ...fakeClock(),
    });
    expect(result.okCount + result.errorCount).toBe(9);
    expect(result.errorCount).toBeGreaterThan(0);
    expect(result.errorRatePct).toBeGreaterThan(0);
    expect(result.topErrors[0]?.error).toBe('nonce too low');
  });
});

// ─────────────────────────────────────────────────────────────
// Stress campaigns
// ─────────────────────────────────────────────────────────────

function campaignDoc(overrides: Record<string, unknown> = {}): unknown {
  return {
    specVersion: CAMPAIGN_SPEC_VERSION,
    campaignId: 'nightly-soak',
    version: 1,
    seed: 'campaign-seed',
    concurrency: 4,
    timeoutMs: 5000,
    phases: [
      { name: 'ramp-up', durationSec: 60, targetTps: 5 },
      { name: 'hold', durationSec: 120, targetTps: 10 },
    ],
    ...overrides,
  };
}

function campaign(overrides: Partial<StressCampaign> = {}): StressCampaign {
  const parsed = parseStressCampaign(campaignDoc());
  if (!parsed.scenario) throw new Error('fixture campaign must parse');
  return { ...parsed.scenario, ...overrides };
}

describe('parseStressCampaign', () => {
  it('parses a valid campaign with a schedule', () => {
    const parsed = parseStressCampaign(
      campaignDoc({ schedule: { anchor: '2026-01-05T02:00:00Z', intervalMinutes: 1440 }, maxErrorRatePct: 5 })
    );
    expect(parsed.valid).toBe(true);
    expect(parsed.scenario?.schedule?.intervalMinutes).toBe(1440);
    expect(parsed.scenario?.maxErrorRatePct).toBe(5);
  });

  it('rejects duplicate phase names', () => {
    const parsed = parseStressCampaign(
      campaignDoc({
        phases: [
          { name: 'hold', durationSec: 10, targetTps: 1 },
          { name: 'hold', durationSec: 10, targetTps: 2 },
        ],
      })
    );
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join('\n')).toContain('duplicated');
  });

  it('rejects declaring the XDC mainnet chain id', () => {
    const parsed = parseStressCampaign(campaignDoc({ allowedChainIds: [XDC_MAINNET_CHAIN_ID] }));
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join('\n')).toContain('mainnet');
  });

  it('rejects an invalid schedule', () => {
    expect(parseStressCampaign(campaignDoc({ schedule: { anchor: 'not-a-date', intervalMinutes: 60 } })).valid).toBe(
      false
    );
    expect(parseStressCampaign(campaignDoc({ schedule: { anchor: '2026-01-05T02:00:00Z', intervalMinutes: 0 } })).valid).toBe(
      false
    );
  });
});

describe('campaign scheduling', () => {
  const scheduled = campaign({
    schedule: { anchor: '2026-01-05T02:00:00Z', intervalMinutes: 1440 },
  });
  const anchorMs = Date.parse('2026-01-05T02:00:00Z');
  const dayMs = 1440 * 60_000;

  it('sums phase durations', () => {
    expect(campaignDurationSec(campaign())).toBe(180);
  });

  it('returns null next start without a schedule', () => {
    expect(nextCampaignStart(campaign(), anchorMs)).toBeNull();
  });

  it('returns the anchor when asked before it', () => {
    expect(nextCampaignStart(scheduled, anchorMs - dayMs)).toBe(anchorMs);
  });

  it('returns the anchor when asked exactly at it', () => {
    expect(nextCampaignStart(scheduled, anchorMs)).toBe(anchorMs);
  });

  it('rolls to the next interval after the anchor', () => {
    expect(nextCampaignStart(scheduled, anchorMs + 1)).toBe(anchorMs + dayMs);
    expect(nextCampaignStart(scheduled, anchorMs + 3 * dayMs + 60_000)).toBe(anchorMs + 4 * dayMs);
  });

  it('lists starts inside a window', () => {
    expect(campaignStartsBetween(scheduled, anchorMs, anchorMs + 3 * dayMs)).toEqual([
      anchorMs,
      anchorMs + dayMs,
      anchorMs + 2 * dayMs,
    ]);
    expect(campaignStartsBetween(campaign(), anchorMs, anchorMs + dayMs)).toEqual([]);
  });
});

describe('runStressCampaign', () => {
  function phaseResult(errorRatePct: number) {
    return {
      txCount: 10,
      okCount: Math.round(10 * (1 - errorRatePct / 100)),
      errorCount: 10 - Math.round(10 * (1 - errorRatePct / 100)),
      errorRatePct,
      achievedTps: 5,
    };
  }

  function stubRunPhase(results: Array<ReturnType<typeof phaseResult>>) {
    const seen: SpamScenario[] = [];
    let i = 0;
    const runPhase = async (scenario: SpamScenario) => {
      seen.push(scenario);
      const r = results[Math.min(i++, results.length - 1)]!;
      return { ...r, scenarioId: scenario.scenarioId } as any;
    };
    return { seen, runPhase };
  }

  it('expands phases into reproducible spam scenarios', async () => {
    const c = campaign();
    const { seen, runPhase } = stubRunPhase([phaseResult(0), phaseResult(0)]);
    await runStressCampaign({ campaign: c, payloads: PAYLOADS, runPhase, ...fakeClock() });
    expect(seen).toHaveLength(2);
    expect(seen[0]?.seed).toBe('campaign-seed:ramp-up');
    expect(seen[1]?.seed).toBe('campaign-seed:hold');
    expect(seen[0]?.txCount).toBe(5 * 60);
    expect(seen[1]?.txCount).toBe(10 * 120);
    expect(seen[0]?.payloads).toEqual(PAYLOADS);
    // phaseToSpamScenario agrees with what the runner produced
    expect(seen[0]).toEqual(phaseToSpamScenario(c, c.phases[0]!, PAYLOADS));
  });

  it('scores pass when the overall error rate is within the gate', async () => {
    const { runPhase } = stubRunPhase([phaseResult(0), phaseResult(10)]);
    const result = await runStressCampaign({
      campaign: campaign({ maxErrorRatePct: 10 }),
      payloads: PAYLOADS,
      runPhase,
      ...fakeClock(),
    });
    expect(result.verdict).toBe('pass');
    expect(result.overall.errorRatePct).toBe(5);
    expect(result.overall.txCount).toBe(20);
  });

  it('scores fail when the overall error rate exceeds the gate', async () => {
    const { runPhase } = stubRunPhase([phaseResult(50), phaseResult(50)]);
    const result = await runStressCampaign({
      campaign: campaign({ maxErrorRatePct: 5 }),
      payloads: PAYLOADS,
      runPhase,
      ...fakeClock(),
    });
    expect(result.verdict).toBe('fail');
    expect(result.overall.errorRatePct).toBe(50);
  });

  it('is unscored when the campaign pins no gate', async () => {
    const { runPhase } = stubRunPhase([phaseResult(90), phaseResult(90)]);
    const result = await runStressCampaign({ campaign: campaign(), payloads: PAYLOADS, runPhase, ...fakeClock() });
    expect(result.verdict).toBe('unscored');
    expect(result.maxErrorRatePct).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────
// Chaos drills
// ─────────────────────────────────────────────────────────────

function drillDoc(overrides: Record<string, unknown> = {}): unknown {
  return {
    specVersion: DRILL_SPEC_VERSION,
    drillId: 'endpoint-blackout',
    version: 1,
    endpoints: [
      { name: 'primary', url: 'http://localhost:8545/primary' },
      { name: 'secondary', url: 'http://localhost:8545/secondary' },
    ],
    steps: [
      { action: 'expectHealthy', target: 'primary' },
      { action: 'fault', target: 'primary' },
      { action: 'expectOutage', target: 'primary', withinSec: 5 },
      { action: 'heal', target: 'primary' },
      { action: 'expectRecovery', target: 'primary', withinSec: 5 },
    ],
    ...overrides,
  };
}

function drill(overrides: Partial<ChaosDrill> = {}): ChaosDrill {
  const parsed = parseChaosDrill(drillDoc());
  if (!parsed.scenario) throw new Error('fixture drill must parse');
  return { ...parsed.scenario, ...overrides };
}

/** Simulated fault backend: requests to faulted URLs fail locally. */
function simulatedBackend() {
  const faulted = new Set<string>();
  const urls: Record<string, string> = {
    primary: 'http://localhost:8545/primary',
    secondary: 'http://localhost:8545/secondary',
  };
  const controller: FaultController = {
    async applyFault(target) {
      faulted.add(urls[target] ?? target);
    },
    async clearFault(target) {
      faulted.delete(urls[target] ?? target);
    },
  };
  const fetchImpl = (async (input: any, init?: any) => {
    const url = String(input);
    if (faulted.has(url)) throw new Error('connect ECONNREFUSED (simulated fault)');
    const body = JSON.parse(String(init?.body ?? '{}'));
    return {
      ok: true,
      json: async () => ({ jsonrpc: '2.0', id: 1, result: body.method === 'eth_blockNumber' ? '0x10' : null }),
    } as Response;
  }) as typeof fetch;
  return { controller, fetchImpl, faulted };
}

describe('parseChaosDrill', () => {
  it('parses a valid drill', () => {
    const parsed = parseChaosDrill(drillDoc());
    expect(parsed.valid).toBe(true);
    expect(parsed.scenario?.steps).toHaveLength(5);
  });

  it('rejects steps targeting undeclared endpoints', () => {
    const parsed = parseChaosDrill(
      drillDoc({ steps: [{ action: 'fault', target: 'ghost' }] })
    );
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join('\n')).toContain('target');
  });

  it('requires withinSec for expectOutage/expectRecovery', () => {
    const parsed = parseChaosDrill(drillDoc({ steps: [{ action: 'expectOutage', target: 'primary' }] }));
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join('\n')).toContain('withinSec');
  });

  it('requires durationSec for wait', () => {
    const parsed = parseChaosDrill(drillDoc({ steps: [{ action: 'wait' }] }));
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join('\n')).toContain('durationSec');
  });

  it('rejects endpoint urls that are not http(s)', () => {
    const parsed = parseChaosDrill(
      drillDoc({ endpoints: [{ name: 'primary', url: 'ws://localhost:8546' }] })
    );
    expect(parsed.valid).toBe(false);
  });
});

describe('runChaosDrill', () => {
  it('passes a full blackout drill with per-step evidence', async () => {
    const { controller, fetchImpl } = simulatedBackend();
    const result = await runChaosDrill({ drill: drill(), faultController: controller, fetchImpl, ...fakeClock() });
    expect(result.verdict).toBe('pass');
    expect(result.steps.map((s) => s.action)).toEqual([
      'expectHealthy',
      'fault',
      'expectOutage',
      'heal',
      'expectRecovery',
    ]);
    expect(result.steps.every((s) => s.ok)).toBe(true);
    expect(result.cleanupErrors).toEqual([]);
  });

  it('fails when the expected outage never happens', async () => {
    const { controller, fetchImpl } = simulatedBackend();
    const d = drill({
      steps: [
        { action: 'expectHealthy', target: 'primary' },
        { action: 'expectOutage', target: 'primary', withinSec: 1 },
      ],
    });
    const result = await runChaosDrill({ drill: d, faultController: controller, fetchImpl, ...fakeClock() });
    expect(result.verdict).toBe('fail');
    expect(result.steps[0]?.ok).toBe(true);
    expect(result.steps[1]?.ok).toBe(false);
    expect(result.steps[1]?.detail).toContain('still healthy');
  });

  it('heals outstanding faults on exit even without a heal step', async () => {
    const { controller, fetchImpl, faulted } = simulatedBackend();
    const d = drill({
      steps: [
        { action: 'fault', target: 'primary' },
        { action: 'expectOutage', target: 'primary', withinSec: 1 },
      ],
    });
    const result = await runChaosDrill({ drill: d, faultController: controller, fetchImpl, ...fakeClock() });
    expect(result.verdict).toBe('pass');
    expect(faulted.size).toBe(0);
  });

  it('reports cleanup failures without rewriting the verdict', async () => {
    const { controller, fetchImpl } = simulatedBackend();
    const flaky: FaultController = {
      applyFault: controller.applyFault,
      clearFault: async () => {
        throw new Error('control plane unreachable');
      },
    };
    const d = drill({ steps: [{ action: 'fault', target: 'primary' }] });
    const result = await runChaosDrill({ drill: d, faultController: flaky, fetchImpl, ...fakeClock() });
    expect(result.verdict).toBe('pass');
    expect(result.cleanupErrors).toHaveLength(1);
    expect(result.cleanupErrors[0]).toContain('control plane unreachable');
  });

  it('records wait steps', async () => {
    const { controller, fetchImpl } = simulatedBackend();
    const d = drill({ steps: [{ action: 'wait', durationSec: 3 }] });
    const clock = fakeClock();
    const result = await runChaosDrill({ drill: d, faultController: controller, fetchImpl, ...clock });
    expect(result.verdict).toBe('pass');
    expect(result.steps[0]?.detail).toBe('waited 3s');
    expect(clock.nowFn()).toBe(3000);
  });
});

/**
 * CLI tests for issue #756 — scripts/testnet-spammer.ts,
 * scripts/stress-campaign.ts, scripts/chaos-drill.ts.
 *
 * The spammer/campaign tests run against a local JSON-RPC double; the
 * chaos-drill test uses the default simulated fault backend, so nothing
 * here touches a live network.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const runScript = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '../../..');
const DASHBOARD_DIR = path.join(REPO_ROOT, 'dashboard');
const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const CLI_TIMEOUT = 60_000;

const PAYLOADS = ['0xaaaa1111', '0xbbbb2222', '0xcccc3333'];
const TX_HASH = '0x' + 'ab'.repeat(32);

let tmpDir: string;
let server: http.Server;
let baseUrl: string;
/** Test-controlled server behaviour. */
let chainIdHex = '0x33'; // Apothem (51) by default
let sendFails = false;

function writeJson(name: string, doc: unknown): string {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, JSON.stringify(doc));
  return p;
}

async function cli(script: string, args: string[]) {
  try {
    const { stdout, stderr } = await runScript(NPX, ['tsx', path.join(REPO_ROOT, 'scripts', script), ...args], {
      cwd: DASHBOARD_DIR,
      timeout: CLI_TIMEOUT,
    });
    return { code: 0, stdout, stderr };
  } catch (err: any) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skynet-756-'));
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { method } = JSON.parse(body || '{}');
      let payload: Record<string, unknown>;
      if (method === 'eth_chainId') {
        payload = { result: chainIdHex };
      } else if (method === 'eth_blockNumber') {
        payload = { result: '0x10' };
      } else if (method === 'eth_sendRawTransaction') {
        payload = sendFails ? { error: { code: -32000, message: 'nonce too low' } } : { result: TX_HASH };
      } else {
        payload = { error: { code: -32601, message: 'method not found' } };
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...payload }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no server address');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function spamScenarioDoc(overrides: Record<string, unknown> = {}) {
  return {
    specVersion: 'spam-scenario/v1',
    scenarioId: 'cli-self-transfer',
    version: 1,
    seed: 'cli-test-seed',
    txCount: 5,
    targetTps: 50,
    concurrency: 2,
    timeoutMs: 5000,
    payloads: PAYLOADS,
    ...overrides,
  };
}

describe('testnet-spammer CLI (#756)', () => {
  it(
    'prints the send plan with --dry-run and sends nothing',
    async () => {
      const scenario = writeJson('spam-dry.json', spamScenarioDoc({ txCount: 10, targetTps: 20 }));
      const r = await cli('testnet-spammer.ts', ['--scenario', scenario, '--dry-run']);
      expect(r.code).toBe(0);
      const plan = JSON.parse(r.stdout);
      expect(plan.dryRun).toBe(true);
      expect(plan.txCount).toBe(10);
      expect(plan.payloadUsage.reduce((a: number, b: number) => a + b, 0)).toBe(10);
    },
    CLI_TIMEOUT
  );

  it(
    'runs a live spam against a testnet endpoint and emits spam-run-result/v1',
    async () => {
      const scenario = writeJson('spam-live.json', spamScenarioDoc());
      const r = await cli('testnet-spammer.ts', ['--scenario', scenario, '--endpoint', baseUrl]);
      expect(r.code).toBe(0);
      const result = JSON.parse(r.stdout);
      expect(result.resultVersion).toBe('spam-run-result/v1');
      expect(result.chainId).toBe(51);
      expect(result.okCount).toBe(5);
      expect(result.errorRatePct).toBe(0);
    },
    CLI_TIMEOUT
  );

  it(
    'refuses to run against XDC mainnet (chain guard, exit 1)',
    async () => {
      chainIdHex = '0x32'; // XDC mainnet (50)
      try {
        const scenario = writeJson('spam-mainnet.json', spamScenarioDoc());
        const r = await cli('testnet-spammer.ts', ['--scenario', scenario, '--endpoint', baseUrl]);
        expect(r.code).toBe(1);
        expect(r.stderr).toContain('chain guard');
        expect(r.stderr).toContain('mainnet');
      } finally {
        chainIdHex = '0x33';
      }
    },
    CLI_TIMEOUT
  );

  it(
    'rejects an invalid scenario (exit 1)',
    async () => {
      const scenario = writeJson('spam-bad.json', spamScenarioDoc({ allowedChainIds: [50] }));
      const r = await cli('testnet-spammer.ts', ['--scenario', scenario, '--dry-run']);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('scenario invalid');
    },
    CLI_TIMEOUT
  );
});

describe('stress-campaign CLI (#756)', () => {
  function campaignDoc(overrides: Record<string, unknown> = {}) {
    return {
      specVersion: 'stress-campaign/v1',
      campaignId: 'cli-soak',
      version: 1,
      seed: 'cli-campaign-seed',
      concurrency: 2,
      timeoutMs: 5000,
      maxErrorRatePct: 5,
      phases: [
        { name: 'ramp-up', durationSec: 1, targetTps: 5 },
        { name: 'hold', durationSec: 1, targetTps: 5 },
      ],
      schedule: { anchor: '2026-01-05T02:00:00Z', intervalMinutes: 1440 },
      ...overrides,
    };
  }

  it(
    'prints the campaign shape and next scheduled start without --run',
    async () => {
      const campaign = writeJson('campaign.json', campaignDoc());
      const r = await cli('stress-campaign.ts', ['--campaign', campaign, '--at', '2026-07-26T00:00:00Z']);
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.campaignId).toBe('cli-soak');
      expect(out.durationSec).toBe(2);
      expect(out.nextScheduledStart).toBe('2026-07-26T02:00:00.000Z');
    },
    CLI_TIMEOUT
  );

  it(
    'executes phases through the spammer and passes under the error gate',
    async () => {
      const campaign = writeJson('campaign-run.json', campaignDoc());
      const payloads = writeJson('payloads.json', PAYLOADS);
      const r = await cli('stress-campaign.ts', [
        '--campaign',
        campaign,
        '--run',
        '--endpoint',
        baseUrl,
        '--payloads',
        payloads,
      ]);
      expect(r.code).toBe(0);
      const result = JSON.parse(r.stdout);
      expect(result.resultVersion).toBe('stress-campaign-result/v1');
      expect(result.verdict).toBe('pass');
      expect(result.phases.map((p: any) => p.name)).toEqual(['ramp-up', 'hold']);
      expect(result.overall.txCount).toBe(10);
    },
    CLI_TIMEOUT
  );

  it(
    'exits 2 when the campaign fails the error-rate gate',
    async () => {
      sendFails = true;
      try {
        const campaign = writeJson('campaign-fail.json', campaignDoc());
        const payloads = writeJson('payloads.json', PAYLOADS);
        const r = await cli('stress-campaign.ts', [
          '--campaign',
          campaign,
          '--run',
          '--endpoint',
          baseUrl,
          '--payloads',
          payloads,
        ]);
        expect(r.code).toBe(2);
        const result = JSON.parse(r.stdout);
        expect(result.verdict).toBe('fail');
        expect(result.overall.errorRatePct).toBe(100);
      } finally {
        sendFails = false;
      }
    },
    CLI_TIMEOUT
  );
});

describe('chaos-drill CLI (#756)', () => {
  function drillDoc(steps: unknown[]) {
    return {
      specVersion: 'chaos-drill/v1',
      drillId: 'cli-blackout',
      version: 1,
      endpoints: [
        { name: 'primary', url: `${baseUrl}/primary` },
        { name: 'secondary', url: `${baseUrl}/secondary` },
      ],
      steps,
    };
  }

  it(
    'passes a blackout drill with the simulated fault backend',
    async () => {
      const drill = writeJson(
        'drill.json',
        drillDoc([
          { action: 'expectHealthy', target: 'primary' },
          { action: 'expectHealthy', target: 'secondary' },
          { action: 'fault', target: 'primary' },
          { action: 'expectOutage', target: 'primary', withinSec: 5 },
          { action: 'expectHealthy', target: 'secondary' },
          { action: 'heal', target: 'primary' },
          { action: 'expectRecovery', target: 'primary', withinSec: 5 },
        ])
      );
      const r = await cli('chaos-drill.ts', ['--drill', drill]);
      expect(r.code).toBe(0);
      const result = JSON.parse(r.stdout);
      expect(result.resultVersion).toBe('chaos-drill-result/v1');
      expect(result.verdict).toBe('pass');
      expect(result.steps).toHaveLength(7);
      expect(result.cleanupErrors).toEqual([]);
    },
    CLI_TIMEOUT
  );

  it(
    'exits 2 when the expected outage never happens',
    async () => {
      const drill = writeJson(
        'drill-fail.json',
        drillDoc([
          { action: 'expectHealthy', target: 'primary' },
          { action: 'expectOutage', target: 'primary', withinSec: 1 },
        ])
      );
      const r = await cli('chaos-drill.ts', ['--drill', drill]);
      expect(r.code).toBe(2);
      const result = JSON.parse(r.stdout);
      expect(result.verdict).toBe('fail');
    },
    CLI_TIMEOUT
  );

  it(
    'rejects an invalid drill (exit 1)',
    async () => {
      const drill = writeJson('drill-bad.json', drillDoc([{ action: 'fault', target: 'ghost' }]));
      const r = await cli('chaos-drill.ts', ['--drill', drill]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('drill invalid');
    },
    CLI_TIMEOUT
  );
});

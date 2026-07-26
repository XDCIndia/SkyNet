/**
 * Tests for issue #690 — external dead man's switch
 * (scripts/dead-mans-switch.mjs).
 *
 * Simulates a SkyNet outage against a local HTTP server: the probe must
 * detect the beacon going dark, fire exactly one webhook alert once the
 * configured window elapses, and send a recovery notice when the beacon
 * comes back.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const runScript = promisify(execFile);
const SCRIPT = path.resolve(__dirname, '../../../scripts/dead-mans-switch.mjs');

let server: http.Server;
let port: number;
let beaconHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
const webhookBodies: Array<{ text?: string }> = [];

function stateFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dms-')), 'state.json');
}

async function run(state: string, extraEnv: Record<string, string> = {}) {
  const env = {
    ...process.env,
    SKYNET_HEALTH_URL: `http://127.0.0.1:${port}/health`,
    DEAD_MANS_SWITCH_WEBHOOK_URL: `http://127.0.0.1:${port}/hook`,
    DEAD_MANS_WINDOW_SECONDS: '0',
    DEAD_MANS_STATE_FILE: state,
    ...extraEnv,
  };
  try {
    const { stdout, stderr } = await runScript(process.execPath, [SCRIPT], { env });
    return { code: 0, stdout, stderr };
  } catch (err: any) {
    return { code: err.code as number, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/hook' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        webhookBodies.push(JSON.parse(body));
        res.writeHead(200).end('ok');
      });
      return;
    }
    beaconHandler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('dead-mans-switch.mjs (#690)', () => {
  it('exits 0 and sends nothing while the beacon is healthy', async () => {
    beaconHandler = (_req, res) =>
      res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ status: 'ok', chain: { lag_seconds: 5 } }));

    const state = stateFile();
    const before = webhookBodies.length;
    const result = await run(state);

    expect(result.code).toBe(0);
    expect(webhookBodies.length).toBe(before);
  });

  it('fires one webhook alert when the beacon goes dark past the window', async () => {
    beaconHandler = (_req, res) => res.writeHead(503).end('down');

    const state = stateFile();
    // Two consecutive dark probes — the alert must fire exactly once.
    const first = await run(state);
    const second = await run(state);

    expect(first.code).toBe(2);
    expect(second.code).toBe(2);
    const alerts = webhookBodies.filter((b) => b.text?.includes('DARK'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.text).toContain('/health');
  }, 20000);

  it('treats an unreachable beacon as dark and alerts', async () => {
    const state = stateFile();
    const result = await run(state, {
      SKYNET_HEALTH_URL: 'http://127.0.0.1:1/health', // nothing listens there
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('DARK');
  }, 20000);

  it('sends a recovery notice once the beacon returns after an alert', async () => {
    const state = stateFile();

    beaconHandler = (_req, res) => res.writeHead(500).end('dark');
    await run(state); // goes dark, alert fires

    beaconHandler = (_req, res) =>
      res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ status: 'ok' }));
    const recovered = await run(state);

    expect(recovered.code).toBe(0);
    const recoveries = webhookBodies.filter((b) => b.text?.includes('recovered'));
    expect(recoveries.length).toBeGreaterThanOrEqual(1);
  }, 20000);

  it('stays silent inside the grace window', async () => {
    beaconHandler = (_req, res) => res.writeHead(503).end('down');

    const state = stateFile();
    const before = webhookBodies.length;
    const result = await run(state, { DEAD_MANS_WINDOW_SECONDS: '3600' });

    expect(result.code).toBe(1); // dark, but inside the window
    expect(webhookBodies.length).toBe(before);
  }, 20000);
});

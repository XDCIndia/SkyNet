import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './cli.js';

const KEY = 'sk_secret_value';

function harness(res: { status?: number; body: unknown } | Error, env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: { url: string; auth?: string }[] = [];
  const f = (async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, auth: init.headers.Authorization });
    if (res instanceof Error) throw res;
    const status = res.status ?? 200;
    return { ok: status < 400, status, json: async () => res.body };
  }) as unknown as typeof fetch;
  const io = {
    env: { SKYNET_API_URL: 'https://sn.test/', SKYNET_API_KEY: KEY, ...env },
    fetch: f,
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
  };
  return { io, out, err, calls };
}

test('nodes prints a table and calls /api/v1/nodes with bearer key', async () => {
  const h = harness({ body: { success: true, nodes: [{ id: 'a1', name: 'geth-1', status: 'healthy' }] } });
  assert.equal(await run(['nodes'], h.io), 0);
  assert.deepEqual(h.calls, [{ url: 'https://sn.test/api/v1/nodes', auth: `Bearer ${KEY}` }]);
  assert.match(h.out[0]!, /id\s+name\s+status/);
  assert.match(h.out[0]!, /a1\s+geth-1\s+healthy/);
});

test('--json prints JSON', async () => {
  const h = harness({ body: { success: true, data: { totalNodes: 3 } } });
  assert.equal(await run(['status', '--json'], h.io), 0);
  assert.deepEqual(JSON.parse(h.out[0]!), { totalNodes: 3 });
});

test('routes for node, masternode, epoch, alerts', async () => {
  const h = harness({ body: { success: true, data: {} } });
  await run(['node', 'n 1'], h.io);
  await run(['masternode', 'xdc0abc'], h.io);
  await run(['epoch'], h.io);
  await run(['alerts'], h.io);
  assert.deepEqual(
    h.calls.map((c) => c.url),
    [
      'https://sn.test/api/v1/nodes/n%201',
      'https://sn.test/api/v1/masternodes/xdc0abc',
      'https://sn.test/api/v1/consensus/epoch-status',
      'https://sn.test/api/v1/alerts',
    ]
  );
});

test('block-time reads averageBlockTime from epoch-status', async () => {
  const h = harness({ body: { success: true, data: { averageBlockTime: 2.03 } } });
  assert.equal(await run(['block-time', '--json'], h.io), 0);
  assert.deepEqual(JSON.parse(h.out[0]!), { averageBlockTimeSeconds: 2.03 });
});

test('usage errors exit 2: unknown cmd, missing arg, no command, bad flag, missing url', async () => {
  for (const argv of [['bogus'], ['node'], [], ['nodes', '--nope']]) {
    assert.equal(await run(argv, harness({ body: {} }).io), 2, argv.join(' '));
  }
  assert.equal(await run(['nodes'], harness({ body: {} }, { SKYNET_API_URL: '' }).io), 2);
});

test('missing API key exits 2 for alerts', async () => {
  const h = harness({ body: {} }, { SKYNET_API_KEY: '' });
  assert.equal(await run(['alerts'], h.io), 2);
  assert.equal(h.calls.length, 0);
});

test('HTTP error exits 1 and never prints the key', async () => {
  const h = harness({ status: 401, body: { success: false, error: 'Unauthorized' } });
  assert.equal(await run(['alerts'], h.io), 1);
  assert.match(h.err[0]!, /Unauthorized \(HTTP 401\)/);
  assert.ok(![...h.out, ...h.err].some((s) => s.includes(KEY)));
});

test('network failure exits 1', async () => {
  assert.equal(await run(['status'], harness(new Error('ECONNREFUSED')).io), 1);
});

test('--help exits 0', async () => {
  const h = harness({ body: {} });
  assert.equal(await run(['--help'], h.io), 0);
  assert.match(h.out[0]!, /Usage: skynet/);
});

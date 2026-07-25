// Smoke test: simulate a geth ethstats client against the local server.
import WebSocket from 'ws';

const URL = 'ws://127.0.0.1:3007/api';
const results = [];

function log(ok, msg) {
  results.push([ok, msg]);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`);
}

// 1. Wrong secret must be rejected (fail-closed auth)
await new Promise((resolve) => {
  const ws = new WebSocket(URL);
  ws.on('open', () => {
    ws.send(JSON.stringify({ emit: ['hello', { id: 'bad-node', info: {}, secret: 'wrong' }] }));
  });
  ws.on('close', (code) => {
    log(code === 1008, `bad secret rejected with close code ${code} (expected 1008)`);
    resolve();
  });
  ws.on('error', () => resolve());
});

// 2. Valid hello → ready; node-ping → node-pong; stats accepted
await new Promise((resolve) => {
  const ws = new WebSocket(URL);
  let gotReady = false, gotPong = false;
  const timer = setTimeout(() => { ws.close(); resolve(); }, 4000);

  ws.on('open', () => {
    ws.send(JSON.stringify({ emit: ['hello', {
      id: 'smoke-node-1',
      info: { node: 'Geth/v1.4.6-stable/linux-amd64', net: '50', port: 30303, coinbase: '0xabc' },
      secret: 's3cret-a',
    }] }));
  });

  ws.on('message', (data) => {
    const raw = data.toString();
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (Array.isArray(msg.emit)) {
      if (msg.emit[0] === 'ready') {
        gotReady = true;
        log(true, 'server replied "ready" after valid hello');
        ws.send(JSON.stringify({ emit: ['node-ping', { id: 'smoke-node-1', clientTime: '2026-07-25T00:00:00.000Z' }] }));
      }
      if (msg.emit[0] === 'node-pong') {
        gotPong = true;
        const p = msg.emit[1] || {};
        log(p.clientTime === '2026-07-25T00:00:00.000Z' && typeof p.serverTime === 'number',
          `node-pong echoes clientTime and adds serverTime`);
        // stats + block + pending + latency (DB writes will fail w/o postgres; server must not crash)
        ws.send(JSON.stringify({ emit: ['stats', { id: 'smoke-node-1', stats: { active: true, syncing: false, peers: 25, gasPrice: 12500000000, uptime: 99 } }] }));
        ws.send(JSON.stringify({ emit: ['block', { id: 'smoke-node-1', block: { number: 81234567, hash: '0xdeadbeef', miner: '0xabc', transactions: [] } }] }));
        ws.send(JSON.stringify({ emit: ['pending', { id: 'smoke-node-1', stats: { pending: 42 } }] }));
        ws.send(JSON.stringify({ emit: ['latency', { id: 'smoke-node-1', latency: '128' }] }));
        setTimeout(() => { clearTimeout(timer); ws.close(); resolve(); }, 1500);
      }
    }
    // primus ping frames: "primus::ping::<ts>" — just acknowledge receipt works
  });

  ws.on('close', () => {
    if (!gotReady) log(false, 'never received "ready"');
    if (!gotPong) log(false, 'never received "node-pong"');
    clearTimeout(timer);
    resolve();
  });
  ws.on('error', (e) => { log(false, `socket error: ${e.message}`); clearTimeout(timer); resolve(); });
});

// 3. Unauthenticated stats must be rejected
await new Promise((resolve) => {
  const ws = new WebSocket(URL);
  ws.on('open', () => {
    ws.send(JSON.stringify({ emit: ['stats', { id: 'intruder', stats: { peers: 1 } }] }));
  });
  ws.on('close', (code) => {
    log(code === 1008, `pre-auth stats rejected with close code ${code} (expected 1008)`);
    resolve();
  });
  ws.on('error', () => resolve());
});

const failed = results.filter(([ok]) => !ok).length;
console.log(failed === 0 ? '\nALL SMOKE TESTS PASSED' : `\n${failed} SMOKE TEST(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);

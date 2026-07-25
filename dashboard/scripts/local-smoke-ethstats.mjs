// Local end-to-end smoke: hello + block + stats against the PM2 ethstats server
// on ws://127.0.0.1:3007/api using the local secret (ETHSTATS_WS_SECRET=local_skynet_stats).
// Exercises the migration-024 columns (gasUsed/difficulty/txCount/blockTime/latestCommittedBlockInfo)
// and the stats_blocks write path in lib/ethstats-ingest.ts.
import WebSocket from 'ws';

const URL = process.env.ETHSTATS_SMOKE_URL || 'ws://127.0.0.1:3007/api';
const SECRET = process.env.ETHSTATS_WS_SECRET || 'local_skynet_stats';
const NODE_ID = 'smoke-node-1';

const ws = new WebSocket(URL);
const done = (code, msg) => {
  console.log(msg);
  try { ws.close(); } catch {}
  setTimeout(() => process.exit(code), 200);
};
const timer = setTimeout(() => done(1, 'FAIL: timeout waiting for ready'), 8000);

ws.on('open', () => {
  ws.send(JSON.stringify({ emit: ['hello', {
    id: NODE_ID,
    info: { node: 'Geth/v1.4.6-stable/linux-amd64', net: '50', port: 30303, coinbase: '0xabc' },
    secret: SECRET,
  }] }));
});

ws.on('message', (data) => {
  let msg;
  try { msg = JSON.parse(data.toString()); } catch { return; }
  if (!Array.isArray(msg.emit)) return;
  if (msg.emit[0] === 'ready') {
    console.log('PASS: received ready after hello');
    ws.send(JSON.stringify({ emit: ['block', {
      id: NODE_ID,
      block: {
        number: 81234567,
        hash: '0xdeadbeefcafe',
        miner: '0xabc',
        gasUsed: 2100000,
        gasLimit: 84000000,
        difficulty: '12345678901234567890',
        transactions: ['0x1', '0x2', '0x3'],
        timestamp: Math.floor(Date.now() / 1000),
      },
      latestCommittedBlockInfo: {
        number: 81234560,
        round: 42,
        hash: '0xcommittedbeef',
      },
    }] }));
    ws.send(JSON.stringify({ emit: ['stats', { id: NODE_ID, stats: { active: true, syncing: false, peers: 25, gasPrice: 12500000000, uptime: 99, mining: true } }] }));
    ws.send(JSON.stringify({ emit: ['pending', { id: NODE_ID, stats: { pending: 42 } }] }));
    ws.send(JSON.stringify({ emit: ['latency', { id: NODE_ID, latency: '128' }] }));
    setTimeout(() => { clearTimeout(timer); done(0, 'PASS: block+stats+pending+latency sent'); }, 2500);
  }
});

ws.on('close', (code) => console.log(`socket closed: ${code}`));
ws.on('error', (e) => { clearTimeout(timer); done(1, `FAIL: socket error ${e.message}`); });

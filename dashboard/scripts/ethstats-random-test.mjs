#!/usr/bin/env node
/**
 * Smoke-test ethstats dynamic chain allow-all by connecting a synthetic node
 * with a random name + random chain id and verifying it shows up in /api/v1/nodes.
 */
import WebSocket from 'ws';
import crypto from 'crypto';

const SECRETS_RAW = process.env.ETHSTATS_WS_SECRET || '';
const WS_URL = process.env.ETHSTATS_WS_URL || 'ws://localhost:3007/api';
const API_URL = process.env.ETHSTATS_API_URL || 'http://localhost:3005/api/v1/nodes';
const CHAIN_ID = process.env.TEST_CHAIN_ID || String(900000 + Math.floor(Math.random() * 99999));
const NODE_NAME = process.env.TEST_NODE_NAME || `random-test-${crypto.randomBytes(4).toString('hex')}`;

if (!SECRETS_RAW) {
  console.error('ETHSTATS_WS_SECRET is required');
  process.exit(1);
}

// The env value can be a pipe-separated list; use the last entry (the openscan token)
// so this test mimics the ETHSTATS="nodename:xdc_openscan_stats_2026@stats.xdcindia.com:443" flag.
const SECRET = SECRETS_RAW.split('|').pop()?.trim() || SECRETS_RAW;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function send(ws, event, payload) {
  return new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) return reject(new Error('socket not open'));
    ws.send(JSON.stringify({ emit: [event, payload] }), (err) => (err ? reject(err) : resolve()));
  });
}

async function run() {
  console.log(`Connecting ${NODE_NAME} on chain ${CHAIN_ID} to ${WS_URL}`);
  const ws = new WebSocket(WS_URL);

  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  // hello
  await send(ws, 'hello', {
    id: NODE_NAME,
    info: {
      name: NODE_NAME,
      node: `XDC/${NODE_NAME}/v1.0/linux-amd64/go1.26.0`,
      port: 30303,
      net: String(CHAIN_ID),
      protocol: 'eth/68',
      api: 'Web3/1.0',
      os: 'linux',
      os_v: '22.04',
      client: 'XDC/0.0.1',
      canUpdateHistory: false,
    },
    secret: SECRET,
  });

  // wait for ready
  await new Promise((resolve) => {
    const onMsg = (data) => {
      try {
        const parsed = JSON.parse(data);
        if (parsed.emit?.[0] === 'ready') {
          ws.off('message', onMsg);
          resolve();
        }
      } catch {}
    };
    ws.on('message', onMsg);
    setTimeout(() => {
      ws.off('message', onMsg);
      resolve();
    }, 3000);
  });

  // send a block + stats so the node is visible
  const now = Math.floor(Date.now() / 1000);
  await send(ws, 'block', {
    id: NODE_NAME,
    block: {
      number: 1000000 + Math.floor(Math.random() * 1000000),
      hash: `0x${crypto.randomBytes(32).toString('hex')}`,
      parentHash: `0x${crypto.randomBytes(32).toString('hex')}`,
      timestamp: now,
      miner: `0x${crypto.randomBytes(20).toString('hex')}`,
      gasUsed: 1000000,
      gasLimit: 30000000,
      difficulty: 1,
      totalDifficulty: 1000,
      transactions: [{ hash: `0x${crypto.randomBytes(32).toString('hex')}` }],
      transactionsRoot: `0x${crypto.randomBytes(32).toString('hex')}`,
      stateRoot: `0x${crypto.randomBytes(32).toString('hex')}`,
      uncles: [],
    },
  });

  await send(ws, 'stats', {
    id: NODE_NAME,
    stats: {
      active: true,
      syncing: false,
      peers: 25,
      gasPrice: 250000000,
      uptime: 99,
      mining: true,
      hashrate: 0,
    },
  });

  await sleep(1500);
  ws.close();
  await sleep(500);

  // verify visibility via API (the public endpoint only supports network/limit/offset)
  const res = await fetch(`${API_URL}?limit=200`);
  const json = await res.json();
  const found = json.nodes?.find((n) => n.name === NODE_NAME);

  if (!found) {
    console.error(`FAIL: ${NODE_NAME} (chain ${CHAIN_ID}) not visible in ${API_URL}`);
    console.error(JSON.stringify(json, null, 2).slice(0, 500));
    process.exit(1);
  }

  console.log(`PASS: ${NODE_NAME} visible via API — latest_block=${found.latest_block}, last_heartbeat=${found.last_heartbeat}`);
  console.log(JSON.stringify(found, null, 2));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

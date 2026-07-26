/**
 * Sandbox heartbeat loop for the agent-integration CI job (#420).
 *
 * Simulates a real agent end-to-end against a live dashboard:
 *   1. registers a node via POST /api/v1/nodes/register
 *   2. polls a (mock) XDC JSON-RPC endpoint for block height / peer count
 *   3. reports them via POST /api/v1/nodes/heartbeat every interval
 *
 * Unlike the legacy Go agent (agent/main.go), which hard-codes zero metrics,
 * this loop reports whatever the JSON-RPC endpoint actually returns — so the
 * CI assertion on GET /api/v1/nodes/{id}/status catches fake-metric agents.
 *
 * Env:
 *   DASHBOARD_URL          dashboard base URL   (default http://localhost:3005)
 *   XDC_RPC_URL            JSON-RPC endpoint     (default http://localhost:8545 — mock-xdc-rpc.mjs)
 *   HEARTBEAT_INTERVAL_MS  heartbeat interval    (default 10000)
 *   SANDBOX_NODE_ID_FILE   where the registered node UUID is written (default .sandbox-node-id)
 *   SANDBOX_NODE_NAME      node name             (default sandbox-agent-<pid>)
 *
 * Run: npx tsx scripts/sandbox-heartbeat-loop.ts
 */
import { writeFileSync } from 'node:fs';

const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'http://localhost:3005').replace(/\/$/, '');
const XDC_RPC_URL = process.env.XDC_RPC_URL || 'http://localhost:8545';
const INTERVAL_MS = parseInt(process.env.HEARTBEAT_INTERVAL_MS || '10000', 10);
const NODE_ID_FILE = process.env.SANDBOX_NODE_ID_FILE || '.sandbox-node-id';
const NODE_NAME = process.env.SANDBOX_NODE_NAME || `sandbox-agent-${process.pid}`;
const CLIENT_VERSION = 'XDC/v2.6.8-sandbox/linux-amd64';

async function rpc<T>(method: string): Promise<T> {
  const res = await fetch(XDC_RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params: [], id: 1 }),
  });
  if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(`RPC ${method} error: ${JSON.stringify(json.error)}`);
  return json.result as T;
}

async function register(): Promise<{ nodeId: string; apiKey: string }> {
  const res = await fetch(`${DASHBOARD_URL}/api/v1/nodes/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: NODE_NAME,
      host: XDC_RPC_URL,
      rpcUrl: XDC_RPC_URL,
      role: 'fullnode',
      client: 'XDC',
      clientVersion: CLIENT_VERSION,
      network: 'mainnet',
      chainId: 50,
    }),
  });
  const json = await res.json();
  if (!res.ok || !json?.success) {
    throw new Error(`registration failed (HTTP ${res.status}): ${JSON.stringify(json)}`);
  }
  return { nodeId: json.data.nodeId, apiKey: json.data.apiKey };
}

async function heartbeat(nodeId: string, apiKey: string): Promise<void> {
  const [blockHex, peersHex] = await Promise.all([
    rpc<string>('eth_blockNumber'),
    rpc<string>('net_peerCount'),
  ]);
  const res = await fetch(`${DASHBOARD_URL}/api/v1/nodes/heartbeat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      nodeId,
      blockHeight: parseInt(blockHex, 16),
      peerCount: parseInt(peersHex, 16),
      network: 'mainnet',
      syncing: false,
      clientType: 'XDC',
      clientVersion: CLIENT_VERSION,
      chainId: 50,
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !(json as any)?.success) {
    console.error(`[sandbox-agent] heartbeat failed (HTTP ${res.status}):`, JSON.stringify(json));
    return;
  }
  console.log(
    `[sandbox-agent] heartbeat ok node=${nodeId} block=${parseInt(blockHex, 16)} peers=${parseInt(peersHex, 16)}`
  );
}

async function main(): Promise<void> {
  console.log(`[sandbox-agent] registering "${NODE_NAME}" against ${DASHBOARD_URL} (rpc=${XDC_RPC_URL})`);
  const { nodeId, apiKey } = await register();
  writeFileSync(NODE_ID_FILE, nodeId);
  console.log(`[sandbox-agent] registered nodeId=${nodeId} (written to ${NODE_ID_FILE})`);

  await heartbeat(nodeId, apiKey);
  const timer = setInterval(() => {
    heartbeat(nodeId, apiKey).catch((err) =>
      console.error('[sandbox-agent] heartbeat error:', err)
    );
  }, INTERVAL_MS);

  const shutdown = () => {
    clearInterval(timer);
    console.log('[sandbox-agent] shutting down');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[sandbox-agent] fatal:', err);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * Mock XDC JSON-RPC server for the agent-integration CI job (#420).
 *
 * Serves deterministic answers for the handful of JSON-RPC methods an agent
 * needs, so the end-to-end test can assert that exactly these values flow
 * through heartbeat ingestion into GET /api/v1/nodes/{id}/status.
 *
 * Env:
 *   MOCK_RPC_PORT      listen port           (default 8545)
 *   MOCK_BLOCK_HEIGHT  eth_blockNumber reply (default 12345678)
 *   MOCK_PEER_COUNT    net_peerCount reply   (default 17)
 *
 * Importable: createMockXdcRpcServer() is exported for unit tests; the server
 * only starts listening when the file is executed directly.
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';

export const DEFAULT_BLOCK_HEIGHT = 12345678;
export const DEFAULT_PEER_COUNT = 17;

const toHex = (n) => '0x' + Number(n).toString(16);

function handleMethod(method) {
  switch (method) {
    case 'eth_blockNumber':
      return toHex(this.blockHeight);
    case 'net_peerCount':
      return toHex(this.peerCount);
    case 'eth_syncing':
      return false;
    case 'eth_chainId':
      return '0x32'; // 50 — XDC mainnet
    case 'net_version':
      return '50';
    case 'web3_clientVersion':
      return 'XDC/v2.6.8-ci-mock/linux-amd64/go1.22';
    default:
      return undefined;
  }
}

function reply(result, id) {
  if (result === undefined) {
    return { jsonrpc: '2.0', id: id ?? null, error: { code: -32601, message: 'method not found' } };
  }
  return { jsonrpc: '2.0', id: id ?? null, result };
}

export function createMockXdcRpcServer({
  blockHeight = DEFAULT_BLOCK_HEIGHT,
  peerCount = DEFAULT_PEER_COUNT,
} = {}) {
  const ctx = { blockHeight, peerCount };
  return http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'POST only' }));
      return;
    }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }));
        return;
      }
      const bound = handleMethod.bind(ctx);
      const out = Array.isArray(payload)
        ? payload.map((call) => reply(bound(call.method), call.id))
        : reply(bound(payload.method), payload.id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = parseInt(process.env.MOCK_RPC_PORT || '8545', 10);
  const blockHeight = parseInt(process.env.MOCK_BLOCK_HEIGHT || String(DEFAULT_BLOCK_HEIGHT), 10);
  const peerCount = parseInt(process.env.MOCK_PEER_COUNT || String(DEFAULT_PEER_COUNT), 10);
  const server = createMockXdcRpcServer({ blockHeight, peerCount });
  server.listen(port, () => {
    console.log(`mock-xdc-rpc listening on :${port} (blockHeight=${blockHeight}, peerCount=${peerCount})`);
  });
}

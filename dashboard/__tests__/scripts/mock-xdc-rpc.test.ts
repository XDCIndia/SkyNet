import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
// #420: the mock XDC JSON-RPC server backs the agent-integration CI job — its
// deterministic replies are what the end-to-end assertion checks for.
import { createMockXdcRpcServer, DEFAULT_BLOCK_HEIGHT, DEFAULT_PEER_COUNT } from '../../../scripts/mock-xdc-rpc.mjs';

let server: Server;
let baseUrl: string;

async function rpc(method: string): Promise<any> {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params: [], id: 1 }),
  });
  return res.json();
}

beforeAll(async () => {
  server = createMockXdcRpcServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('mock-xdc-rpc (#420)', () => {
  it('returns the default block height as hex', async () => {
    const json = await rpc('eth_blockNumber');
    expect(json.result).toBe('0x' + DEFAULT_BLOCK_HEIGHT.toString(16));
    expect(parseInt(json.result, 16)).toBe(DEFAULT_BLOCK_HEIGHT);
  });

  it('returns the default peer count as hex', async () => {
    const json = await rpc('net_peerCount');
    expect(parseInt(json.result, 16)).toBe(DEFAULT_PEER_COUNT);
  });

  it('reports not syncing and XDC mainnet chain id', async () => {
    expect((await rpc('eth_syncing')).result).toBe(false);
    expect((await rpc('eth_chainId')).result).toBe('0x32');
  });

  it('returns a JSON-RPC error for unknown methods', async () => {
    const json = await rpc('eth_definitelyNotAMethod');
    expect(json.error?.code).toBe(-32601);
    expect(json.result).toBeUndefined();
  });

  it('honours custom block height / peer count', async () => {
    const custom = createMockXdcRpcServer({ blockHeight: 42, peerCount: 3 });
    await new Promise<void>((resolve) => custom.listen(0, '127.0.0.1', resolve));
    const { port } = custom.address() as AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { jsonrpc: '2.0', method: 'eth_blockNumber', id: 1 },
          { jsonrpc: '2.0', method: 'net_peerCount', id: 2 },
        ]),
      });
      const [block, peers] = await res.json();
      expect(parseInt(block.result, 16)).toBe(42);
      expect(parseInt(peers.result, 16)).toBe(3);
    } finally {
      await new Promise<void>((resolve) => custom.close(() => resolve()));
    }
  });
});

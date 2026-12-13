/** #1327: genesis classifier (mocked reference RPC) + stats feed/head rules for genesis-declaring chains. */
import { describe, it, expect, vi } from 'vitest';
import { classifyNodeGenesis, runGenesisCheck, AHEAD_MARGIN } from '@/lib/genesis-check';
import { buildNodesMessageData, withGenesisHeads, STATS_NODES_SQL } from '@/lib/stats-payload';
import { getChainConfig, listGenesisChains } from '@/lib/chains';

const CHAIN = 708091750;
const NEW_HASH = `0x${'a'.repeat(64)}`;
const OLD_HASH = `0x${'b'.repeat(64)}`;
const URL = 'https://ref.example';

const rpc = (handler: () => { status?: number; body?: unknown } | Error) =>
  vi.fn(async () => {
    const r = handler();
    if (r instanceof Error) throw r;
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.body } as Response;
  });
const block = (hash: string) => ({ jsonrpc: '2.0', id: 1, result: { hash } });

describe('classifyNodeGenesis', () => {
  it('match: reference block hash equals the node hash (case-insensitive)', async () => {
    const f = rpc(() => ({ body: block(NEW_HASH) }));
    expect(await classifyNodeGenesis(URL, 100, NEW_HASH.toUpperCase().replace('0X', '0x'), f as any)).toBe('match');
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).params).toEqual(['0x64', false]);
  });
  it('mismatch: block exists with a different hash', async () => {
    expect(await classifyNodeGenesis(URL, 100, OLD_HASH, rpc(() => ({ body: block(NEW_HASH) })) as any)).toBe('mismatch');
  });
  it('not found (node ahead of reference): null', async () => {
    expect(await classifyNodeGenesis(URL, 100, OLD_HASH, rpc(() => ({ body: { jsonrpc: '2.0', id: 1, result: null } })) as any)).toBeNull();
  });
  it('not found and far past the reference tip: mismatch (older genesis at a greater height)', async () => {
    const f = rpc(() => ({ body: { jsonrpc: '2.0', id: 1, result: null } }));
    expect(await classifyNodeGenesis(URL, 13434, OLD_HASH, f as any, 8850)).toBe('mismatch');
    expect(await classifyNodeGenesis(URL, 8850 + AHEAD_MARGIN, OLD_HASH, f as any, 8850)).toBeNull();
    expect(await classifyNodeGenesis(URL, 13434, OLD_HASH, f as any, null)).toBeNull();
  });
  it('an RPC that reports a missing block as an error (eRPC -32014) counts as not found', async () => {
    const f = rpc(() => ({ body: { jsonrpc: '2.0', id: 1, error: { code: -32014, message: 'block not found with number 0x347a' } } }));
    expect(await classifyNodeGenesis(URL, 13434, OLD_HASH, f as any, 8850)).toBe('mismatch');
    expect(await classifyNodeGenesis(URL, 8860, OLD_HASH, f as any, 8850)).toBeNull();
  });
  it('RPC error / HTTP error / network failure: null', async () => {
    expect(await classifyNodeGenesis(URL, 1, OLD_HASH, rpc(() => ({ body: { error: { message: 'boom' } } })) as any)).toBeNull();
    expect(await classifyNodeGenesis(URL, 1, OLD_HASH, rpc(() => ({ status: 502 })) as any)).toBeNull();
    expect(await classifyNodeGenesis(URL, 1, OLD_HASH, rpc(() => new Error('down')) as any)).toBeNull();
  });
  it('malformed node input is never classified', async () => {
    const f = rpc(() => ({ body: block(NEW_HASH) }));
    expect(await classifyNodeGenesis(URL, 0, NEW_HASH, f as any)).toBeNull();
    expect(await classifyNodeGenesis(URL, 5, '0xdeadbeef', f as any)).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
});

describe('runGenesisCheck', () => {
  it('writes only decided verdicts, skips unknown/errors, and queries only genesis chains', async () => {
    const nodes = [
      { id: 'n-match', block_height: '10', block_hash: NEW_HASH },
      { id: 'n-mismatch', block_height: '11', block_hash: OLD_HASH },
      { id: 'n-ahead', block_height: '99999', block_hash: OLD_HASH },
    ];
    const updates: unknown[][] = [];
    const queryFn = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('SELECT')) return { rows: nodes };
      updates.push(params!);
      return { rows: [{}] };
    });
    const f = vi.fn(async (_u: string, init: any) => {
      const h = parseInt(JSON.parse(init.body).params[0], 16);
      const result = h === 99999 ? null : { hash: NEW_HASH };
      return { ok: true, status: 200, json: async () => ({ result }) } as Response;
    });
    const changed = await runGenesisCheck(queryFn as any, f as any);
    expect(changed).toBe(2);
    expect(updates).toEqual([['n-match', 'match'], ['n-mismatch', 'mismatch']]);
    expect(queryFn.mock.calls.every((c) => (c[0] as string).includes('SELECT') ? (c[1] as number[])[0] === CHAIN : true)).toBe(true);
  });
});

describe('runGenesisCheck with a reference tip', () => {
  it('marks a node far past the tip as mismatch, keeps one just ahead unknown', async () => {
    const nodes = [
      { id: 'stale-old', block_height: '13434', block_hash: OLD_HASH },
      { id: 'just-ahead', block_height: '8860', block_hash: NEW_HASH },
    ];
    const updates: unknown[][] = [];
    const queryFn = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('SELECT')) return { rows: nodes };
      updates.push(params!);
      return { rows: [{}] };
    });
    const f = vi.fn(async (_u: string, init: any) => {
      const { method } = JSON.parse(init.body);
      const result = method === 'eth_blockNumber' ? '0x2292' /* 8850 */ : null;
      return { ok: true, status: 200, json: async () => ({ result }) } as Response;
    });
    expect(await runGenesisCheck(queryFn as any, f as any)).toBe(1);
    expect(updates).toEqual([['stale-old', 'mismatch']]);
  });
});

describe('registry declaration', () => {
  it('708091750 declares the pq-devnet-4 genesis in one table', () => {
    const c = getChainConfig(CHAIN);
    expect(c.name).toBe('Ethereum PQ DevNet 4');
    expect(c.genesisHash).toBe('0xe14f9e0b953854b4045eed01a363df9e5a6e5a90542d634be4c7f74abb019f86');
    expect(c.genesisTimestamp).toBe(1797066000);
    expect(listGenesisChains().map((x) => x.chainId)).toEqual([CHAIN]);
  });
});

// Two nodes share chain 708091750: A is on the declared genesis, B on the old one.
const row = (name: string, height: number, status: string | null, chain = CHAIN) => ({
  name, chain_id: chain, network: `chain-${chain}`, block_height: height, block_hash: '0x1', peer_count: 7,
  is_active: true, is_syncing: false, last_seen: new Date('2026-12-13T00:00:00Z'), genesis_status: status,
});
const net = (chain = CHAIN) => ({ chain_id: chain, node_count: 3, active_count: 3, syncing_count: 0, best_block: 13434, blocks_fresh: true });

describe('stats feed on a genesis-declaring chain', () => {
  it('SQL leaves mismatch nodes of that chain out, and only that chain', () => {
    expect(STATS_NODES_SQL).toContain(`COALESCE(n.genesis_status, '') = 'mismatch' AND v.chain_id IN (${CHAIN})`);
  });
  it('a mismatch node is excluded from head, node counts and the node list', () => {
    const out = buildNodesMessageData([row('devnet4', 8700, 'match'), row('devnet3', 13434, 'mismatch')], [net()]);
    expect(out.nodes.map((n) => n.name)).toEqual(['devnet4']);
    expect(out.network[0]).toMatchObject({ chainId: CHAIN, nodeCount: 1, active: 1, bestBlock: 8700 });
  });
  it('an unchecked (NULL) node cannot override a verified head', () => {
    const out = buildNodesMessageData([row('verified', 8700, 'match'), row('unchecked', 13434, null)], [net()]);
    expect(out.network[0]!.bestBlock).toBe(8700);
    expect(out.nodes).toHaveLength(2); // still listed until classified
  });
  it('with no verified node the unchecked nodes decide the head', () => {
    const out = buildNodesMessageData([row('a', 100, null), row('b', 120, null)], [net()]);
    expect(out.network[0]!.bestBlock).toBe(120);
  });
  it('chains without a declared genesis keep the view best_block and ignore the status column', () => {
    const rows = withGenesisHeads([net(50)], [row('x', 1, 'mismatch', 50)]);
    expect(rows[0]!.best_block).toBe(13434);
    expect(buildNodesMessageData([row('x', 1, 'mismatch', 50)], [net(50)]).nodes).toHaveLength(1);
  });
});

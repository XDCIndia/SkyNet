/**
 * #1207 regression: nodes.coinbase must be each node's OWN report.
 *
 * Bug: mapBlock mapped block.miner (the block's sealer) to `coinbase`, and
 * ethstats-server merges every block event into the connection's record, so
 * every node on a chain was stamped with whoever sealed its latest block.
 * This replays the server's merge (Object.assign(hello, block)) for two
 * nodes on chain 2030 and checks the coinbase parameter ($6) of the nodes upsert.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { mapHello, mapBlock, upsertEthstatsNode, type HelloPayload } from '@/lib/ethstats-ingest';

const SEALER = '0x00ce9520a9b47db40f28d69c199d85daa7e15bab';
const A = '0xc33a1ff762a6bcb2309698021cfee0b93efff976';
const B = '0xfe49ac7551a0d2228db5ce011a8b349f09c61c8e';

function session(id: string, coinbase?: string) {
  const hello: HelloPayload = { id, secret: 's', info: { net: '2030', node: 'XDC/v1.17.8', coinbase } };
  const rec = mapHello(hello);
  // Same merge ethstats-server.ts does on a 'block' event.
  Object.assign(rec, mapBlock({
    id,
    block: { number: 105000, hash: '0x' + 'ab'.repeat(32), miner: SEALER, timestamp: Math.floor(Date.now() / 1000) },
  }));
  return rec;
}

async function upsertedCoinbase(rec: ReturnType<typeof session>): Promise<unknown> {
  const query = vi.fn().mockResolvedValue({ rows: [{ id: 'u1' }], rowCount: 0 });
  await upsertEthstatsNode({ query } as unknown as Pool, rec);
  const [sql, params] = query.mock.calls[0] as [string, unknown[]];
  expect(sql).toContain('INSERT INTO skynet.nodes');
  return params[5]; // $6 = coinbase
}

describe('#1207 per-node coinbase', () => {
  it('two nodes on the same chain keep their own different coinbases after a block event', async () => {
    expect(await upsertedCoinbase(session('seal05', A))).toBe(A);
    expect(await upsertedCoinbase(session('seal07', B))).toBe(B);
  });

  it('a node that reports no coinbase is never filled from the block miner (stays NULL → COALESCE keeps its own value)', async () => {
    expect(await upsertedCoinbase(session('sync09'))).toBeNull();
  });

  it('repair migration 294 clears only rows carrying the miner fingerprint (own block hash + equal miner)', () => {
    const sql = readFileSync(join(__dirname, '../../migrations/294_nodes_coinbase_miner_repair.up.sql'), 'utf8')
      .replace(/--.*$/gm, '');
    expect(sql).toMatch(/SET coinbase = NULL/);
    expect(sql).toMatch(/b\.chain_id = n\.chain_id/);
    expect(sql).toMatch(/b\.hash = n\.block_hash/);
    expect(sql).toMatch(/lower\(b\.miner\) = lower\(n\.coinbase\)/);
    expect(sql.match(/UPDATE/g)).toHaveLength(1);
  });

  it('the block miner still reaches stats_blocks.miner', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: 'u1' }], rowCount: 0 });
    // Chain 50 persists block rows (persistBlocks=true); memory-only chains use
    // stats_block_live notify instead of skynet.stats_blocks inserts.
    await upsertEthstatsNode({ query } as unknown as Pool, { ...session('seal05', A), chainId: 50, network: 'mainnet' });
    const blocks = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO skynet.stats_blocks'));
    expect(blocks?.[1][3]).toBe(SEALER);
  });
});
